import { execFile } from 'node:child_process';
import { describe, expect, it } from 'vitest';

interface StandaloneRunResult {
  exitCode: number | string | null;
  stdout: string;
  stderr: string;
}

function runStandalone(script: string, timeoutMs = 15_000): Promise<StandaloneRunResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script],
      {
        cwd: process.cwd(),
        timeout: timeoutMs,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        const exitCode =
          err === null
            ? 0
            : typeof err.code === 'number' || typeof err.code === 'string'
              ? err.code
              : null;
        resolve({
          exitCode,
          stdout: stdout.trim(),
          stderr: stderr.trim(),
        });
      },
    );
  });
}

describe('Standalone Node event-loop deadline timers', () => {
  it('keeps SapiFallbackProvider.synthesize() deadline timer refd until TimeoutError fires', async () => {
    const res = await runStandalone(`
      import { PassThrough } from 'node:stream';
      import { SapiFallbackProvider } from './src/tts/sapi-fallback.ts';

      const provider = new SapiFallbackProvider({
        platform: 'win32',
        timeoutMs: 60,
        spawnFn: () => ({
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          on() {},
          once() {},
          kill() {},
        }),
      });

      try {
        await provider.synthesize({
          text: 'hola',
          voice: 'es-ES',
          rate: '+0%',
          pitch: '+0Hz',
        });
        console.log('UNEXPECTED_RESOLVE');
      } catch (err) {
        console.log('CAUGHT:' + err.name + ':' + err.message);
      }
    `);

    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(/^CAUGHT:TimeoutError:Windows SAPI5 timeout tras 60ms$/);
  });

  it('keeps EdgeTtsProvider (Communicate, WebSocket, listEdgeVoices, clock-skew) deadline timers refd', async () => {
    const [commRes, wsRes, voicesRes, voicesJsonRes, skewRes] = await Promise.all([
      runStandalone(`
        import { EdgeTtsProvider } from './src/tts/edge-tts-provider.ts';

        class HangingCommunicate {
          stream() {
            return {
              async *[Symbol.asyncIterator]() {
                await new Promise(() => {});
                yield { type: 'audio', data: Buffer.alloc(0) };
              },
            };
          }
        }

        const provider = new EdgeTtsProvider({
          timeoutMs: 60,
          communicateClass: HangingCommunicate,
        });

        try {
          await provider.synthesize({
            text: 'hola',
            voice: 'es-CO-GonzaloNeural',
            rate: '+0%',
            pitch: '+0Hz',
          });
          console.log('UNEXPECTED_RESOLVE');
        } catch (err) {
          console.log('CAUGHT:' + err.name + ':' + err.message);
        }
      `),
      runStandalone(`
        import { EdgeTtsProvider } from './src/tts/edge-tts-provider.ts';

        const provider = new EdgeTtsProvider({
          timeoutMs: 60,
          webSocketFactory: () => ({
            readyState: 0,
            addEventListener() {},
            removeEventListener() {},
            send() {},
            close() {},
          }),
        });

        try {
          await provider.synthesize({
            text: 'hola',
            voice: 'es-CO-GonzaloNeural',
            rate: '+0%',
            pitch: '+0Hz',
          });
          console.log('UNEXPECTED_RESOLVE');
        } catch (err) {
          console.log('CAUGHT:' + err.name + ':' + err.message);
        }
      `),
      runStandalone(`
        import { listEdgeVoices } from './src/tts/edge-tts-provider.ts';

        try {
          await listEdgeVoices({
            timeoutMs: 60,
            fetchFn: () => new Promise(() => {}),
          });
          console.log('UNEXPECTED_RESOLVE');
        } catch (err) {
          console.log('CAUGHT:' + err.name + ':' + err.message);
        }
      `),
      runStandalone(`
        import { listEdgeVoices } from './src/tts/edge-tts-provider.ts';

        try {
          await listEdgeVoices({
            timeoutMs: 60,
            fetchFn: async () => ({
              ok: true,
              status: 200,
              headers: new Headers(),
              json: () => new Promise(() => {}),
            }),
          });
          console.log('UNEXPECTED_RESOLVE');
        } catch (err) {
          console.log('CAUGHT:' + err.name + ':' + err.message);
        }
      `),
      runStandalone(`
        import {
          EdgeTtsProvider,
          resetEdgeDrmStateForTesting,
        } from './src/tts/edge-tts-provider.ts';

        resetEdgeDrmStateForTesting();
        const provider = new EdgeTtsProvider({
          timeoutMs: 180,
          webSocketFactory: () => {
            const listeners = new Map();
            const ws = {
              readyState: 0,
              addEventListener(type, fn) {
                listeners.set(type, fn);
              },
              removeEventListener(type) {
                listeners.delete(type);
              },
              send() {},
              close() {},
            };
            queueMicrotask(() => listeners.get('error')?.({ message: '403' }));
            return ws;
          },
          fetchFn: () => new Promise(() => {}),
        });

        try {
          await provider.synthesize({
            text: 'hola',
            voice: 'es-CO-GonzaloNeural',
            rate: '+0%',
            pitch: '+0Hz',
          });
          console.log('UNEXPECTED_RESOLVE');
        } catch (err) {
          console.log('CAUGHT:' + err.name + ':' + err.message);
        }
      `),
    ]);

    expect(commRes.exitCode).toBe(0);
    expect(commRes.stdout).toMatch(/^CAUGHT:TimeoutError:Edge TTS timeout tras 60ms$/);

    expect(wsRes.exitCode).toBe(0);
    expect(wsRes.stdout).toMatch(/^CAUGHT:TimeoutError:Edge TTS timeout tras 60ms$/);

    expect(voicesRes.exitCode).toBe(0);
    expect(voicesRes.stdout).toBe('CAUGHT:TimeoutError:Edge voices list timeout tras 60ms');

    expect(voicesJsonRes.exitCode).toBe(0);
    expect(voicesJsonRes.stdout).toBe('CAUGHT:TimeoutError:Edge voices list timeout tras 60ms');

    expect(skewRes.exitCode).toBe(0);
    expect(skewRes.stdout).toMatch(/^CAUGHT:HandshakeError:/);
  });

  it('keeps InnerTubeSource and GrpcOfficialSource awaited deadline timers refd', async () => {
    const [innertubeRes, grpcRes] = await Promise.all([
      runStandalone(`
        import { InnerTubeSource } from './src/sources/innertube-source.ts';

        const source = new InnerTubeSource({
          connectTimeoutMs: 60,
          youtubeiLoader: () => new Promise(() => {}),
        });

        try {
          await source.start('dQw4w9WgXcQ', {
            onEvent() {},
            onStatus() {},
          });
          console.log('UNEXPECTED_RESOLVE');
        } catch (err) {
          console.log('CAUGHT:' + err.message);
        }
      `),
      runStandalone(`
        import { GrpcOfficialSource } from './src/sources/grpc-source.ts';

        const source = new GrpcOfficialSource({
          apiKey: 'test-api-key',
          fetchTimeoutMs: 60,
          fetchFn: () => new Promise(() => {}),
        });

        try {
          await source.start('dQw4w9WgXcQ', {
            onEvent() {},
            onStatus() {},
          });
          console.log('UNEXPECTED_RESOLVE');
        } catch (err) {
          console.log('CAUGHT:' + err.message);
        }
      `),
    ]);

    expect(innertubeRes.exitCode).toBe(0);
    expect(innertubeRes.stdout).toMatch(/^CAUGHT:Tiempo de espera agotado.*60ms/);

    expect(grpcRes.exitCode).toBe(0);
    expect(grpcRes.stdout).toBe('CAUGHT:Búsqueda de activeLiveChatId abortada o fuera de tiempo');
  });

  it('keeps ObsBridge connect/disconnect deadlines refd while background reconnect and SafeSmoothedQueue stay unrefd', async () => {
    const [obsConnectRes, obsDisconnectRes, queueRes] = await Promise.all([
      runStandalone(`
        import { ObsBridge } from './src/obs/obs-bridge.ts';

        const logs = [];
        const bridge = new ObsBridge({
          connectTimeoutMs: 60,
          reconnectMs: 60_000,
          clientFactory: () => ({
            on() {},
            removeAllListeners() {},
            connect: () => new Promise(() => {}),
            disconnect: async () => {},
            call: async () => ({ monitorType: 'OBS_MONITORING_TYPE_MONITOR_ONLY' }),
          }),
        });

        await bridge.start(
          {
            enabled: true,
            url: 'ws://127.0.0.1:4455',
            password: '',
            playerInputName: 'TTS',
            signalInputName: 'SIG',
            streamAudioEnabled: true,
          },
          {
            onHotkeyAction() {},
            onConnectionChange() {},
            onLog: (_level, message) => logs.push(message),
          },
        );

        // reconnectTimer (60s) is armed here; process must exit promptly because it stays unref'd.
        console.log('LOGS:' + JSON.stringify(logs));
      `),
      runStandalone(`
        import { ObsBridge } from './src/obs/obs-bridge.ts';

        let lastConnected = null;
        const bridge = new ObsBridge({
          clientFactory: () => ({
            on() {},
            removeAllListeners() {},
            connect: async () => {},
            disconnect: () => new Promise(() => {}),
            call: async () => ({ monitorType: 'OBS_MONITORING_TYPE_MONITOR_ONLY' }),
          }),
        });

        await bridge.start(
          {
            enabled: true,
            url: 'ws://127.0.0.1:4455',
            password: '',
            playerInputName: 'TTS',
            signalInputName: 'SIG',
            streamAudioEnabled: false,
          },
          {
            onHotkeyAction() {},
            onConnectionChange: (connected) => {
              lastConnected = connected;
            },
          },
        );

        await bridge.stop();
        console.log('STOPPED:' + String(lastConnected));
      `),
      runStandalone(
        `
        import { SafeSmoothedQueue } from './src/sources/innertube-source.ts';

        let now = 1_000;
        const queue = new SafeSmoothedQueue({ nowFn: () => now });
        queue.callback = () => {};
        queue.enqueueActionGroup([{ id: 1 }]);
        const firstHasRef = queue.next_update_id?.hasRef?.();
        queue.emitSmoothedActions();
        now += 60_000;
        queue.enqueueActionGroup([{ id: 2 }]);
        queue.enqueueActionGroup([{ id: 3 }]);
        queue.emitSmoothedActions();
        const secondHasRef = queue.next_update_id?.hasRef?.();
        console.log('TIMERS:' + String(firstHasRef) + ':' + String(secondHasRef));
      `,
        10_000,
      ),
    ]);

    expect(obsConnectRes.exitCode).toBe(0);
    expect(obsConnectRes.stdout).toContain('OBS WebSocket timeout tras 60ms');

    expect(obsDisconnectRes.exitCode).toBe(0);
    expect(obsDisconnectRes.stdout).toBe('STOPPED:false');

    expect(queueRes.exitCode).toBe(0);
    expect(queueRes.stdout).toBe('TIMERS:false:false');
  });

  it('keeps closeServerWithTimeout refd when Fastify onClose hangs so shutdown reaches runtime.stop()', async () => {
    const [hungCloseRes, fastCloseRes] = await Promise.all([
      runStandalone(`
        import Fastify from 'fastify';
        import { closeServerWithTimeout } from './src/index.ts';

        const app = Fastify();
        app.addHook('onClose', async () => {
          await new Promise(() => {});
        });
        await app.listen({ port: 0, host: '127.0.0.1' });

        void (async () => {
          await closeServerWithTimeout(app, 60);
          console.log('TEARDOWN_REACHED');
        })();
      `),
      runStandalone(`
        import Fastify from 'fastify';
        import { closeServerWithTimeout } from './src/index.ts';

        const app = Fastify();
        await app.listen({ port: 0, host: '127.0.0.1' });

        const startedAt = Date.now();
        await closeServerWithTimeout(app, 60_000);
        console.log('FAST_CLOSE_MS:' + String(Date.now() - startedAt));
      `),
    ]);

    expect(hungCloseRes.exitCode).toBe(0);
    expect(hungCloseRes.stdout).toBe('TEARDOWN_REACHED');

    expect(fastCloseRes.exitCode).toBe(0);
    const match = /^FAST_CLOSE_MS:(\d+)$/.exec(fastCloseRes.stdout);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBeLessThan(2_000);
  });

  it('keeps ObsBridge RPC callWithTimeout deadline timers refd until TimeoutError fires', async () => {
    const [syncHangRes, setHangRes] = await Promise.all([
      runStandalone(`
        import { ObsBridge } from './src/obs/obs-bridge.ts';

        const logs = [];
        const bridge = new ObsBridge({
          requestTimeoutMs: 60,
          reconnectMs: 60_000,
          clientFactory: () => ({
            on() {},
            removeAllListeners() {},
            connect: async () => {},
            disconnect: async () => {},
            call: () => new Promise(() => {}),
          }),
        });

        await bridge.start(
          {
            enabled: true,
            url: 'ws://127.0.0.1:4455',
            password: '',
            playerInputName: 'TTS',
            signalInputName: 'SIG',
            streamAudioEnabled: true,
          },
          {
            onHotkeyAction() {},
            onConnectionChange() {},
            onLog: (_level, message) => logs.push(message),
          },
        );

        console.log('SYNC_LOGS:' + JSON.stringify(logs));
      `),
      runStandalone(`
        import { ObsBridge, OBS_MONITOR_ONLY } from './src/obs/obs-bridge.ts';

        const logs = [];
        const bridge = new ObsBridge({
          requestTimeoutMs: 60,
          reconnectMs: 60_000,
          clientFactory: () => ({
            on() {},
            removeAllListeners() {},
            connect: async () => {},
            disconnect: async () => {},
            call: (type) => {
              if (type === 'GetInputAudioMonitorType') {
                return Promise.resolve({ monitorType: OBS_MONITOR_ONLY });
              }
              return new Promise(() => {});
            },
          }),
        });

        await bridge.start(
          {
            enabled: true,
            url: 'ws://127.0.0.1:4455',
            password: '',
            playerInputName: 'TTS',
            signalInputName: 'SIG',
            streamAudioEnabled: false,
          },
          {
            onHotkeyAction() {},
            onConnectionChange() {},
            onLog: (_level, message) => logs.push(message),
          },
        );

        const ok = await bridge.setStreamAudioEnabled(true);
        console.log('SET_RESULT:' + String(ok) + ':' + JSON.stringify(logs));
      `),
    ]);

    expect(syncHangRes.exitCode).toBe(0);
    expect(syncHangRes.stdout).toContain('GetInputAudioMonitorType timeout tras 60ms');

    expect(setHangRes.exitCode).toBe(0);
    expect(setHangRes.stdout).toContain('SET_RESULT:false:');
    expect(setHangRes.stdout).toContain('SetInputAudioMonitorType timeout tras 60ms');
  });
});
