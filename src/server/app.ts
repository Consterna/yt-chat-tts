import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RuntimeController } from '../pipeline/runtime.js';
import {
  ConfigPatchSchema,
  WsClientMessageSchema,
  type WsServerMessage,
} from '../shared/schemas.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../../public');

const AUDIO_ID_REGEX = /^[a-f0-9]{16,40}$/;

const CSP_HEADER = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "media-src 'self' blob:",
  "connect-src 'self' ws: wss:",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ');

const TestSpeechBodySchema = z.object({
  text: z.string().max(300).default('Prueba de voz de YouTube Chat TTS'),
});

const FALLBACK_VOICES = [
  {
    ShortName: 'es-CO-GonzaloNeural',
    FriendlyName: 'Gonzalo (Colombia - Hombre)',
    Locale: 'es-CO',
  },
  { ShortName: 'es-CO-SalomeNeural', FriendlyName: 'Salomé (Colombia - Mujer)', Locale: 'es-CO' },
  { ShortName: 'es-MX-JorgeNeural', FriendlyName: 'Jorge (México - Hombre)', Locale: 'es-MX' },
  { ShortName: 'es-MX-DaliaNeural', FriendlyName: 'Dalia (México - Mujer)', Locale: 'es-MX' },
  { ShortName: 'es-ES-AlvaroNeural', FriendlyName: 'Álvaro (España - Hombre)', Locale: 'es-ES' },
  { ShortName: 'es-ES-ElviraNeural', FriendlyName: 'Elvira (España - Mujer)', Locale: 'es-ES' },
  { ShortName: 'es-AR-TomasNeural', FriendlyName: 'Tomás (Argentina - Hombre)', Locale: 'es-AR' },
  { ShortName: 'en-US-AndrewNeural', FriendlyName: 'Andrew (English US)', Locale: 'en-US' },
  {
    ShortName: 'en-US-EmmaMultilingualNeural',
    FriendlyName: 'Emma (Multilingual)',
    Locale: 'en-US',
  },
];

export interface ServerOptions {
  runtime: RuntimeController;
  publicDir?: string;
  heartbeatIntervalMs?: number;
}

interface WsSocketLike {
  readyState: number;
  send(data: string): void;
  ping?(data?: unknown, mask?: boolean, cb?: (err?: Error) => void): void;
  terminate?(): void;
  close?(): void;
  on(event: 'message', listener: (raw: Buffer | ArrayBuffer | Buffer[]) => void): void;
  on(event: 'close', listener: () => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
  on(event: 'pong', listener: () => void): void;
}

interface WsClientMeta {
  role: 'dock' | 'player';
  alive: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function buildServer(options: ServerOptions): Promise<FastifyInstance> {
  const { runtime } = options;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30_000;
  const app = Fastify({ logger: false });
  const startedAt = Date.now();
  const sockets = new Map<WsSocketLike, WsClientMeta>();

  let cachedVoices: typeof FALLBACK_VOICES | null = null;

  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cross-Origin-Resource-Policy', 'same-origin');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Content-Security-Policy', CSP_HEADER);
  });

  await app.register(fastifyWebsocket, {
    preClose(done) {
      const wss = this.websocketServer;
      if (wss.clients) {
        for (const client of wss.clients) {
          try {
            client.terminate();
          } catch {
            // Ignore termination errors during shutdown
          }
        }
      }
      wss.close(done);
    },
  });
  await app.register(fastifyStatic, {
    root: options.publicDir ?? PUBLIC_DIR,
    prefix: '/',
    index: false,
  });

  function updatePlayerCount(): void {
    let players = 0;
    for (const meta of sockets.values()) {
      if (meta.role === 'player') {
        players += 1;
      }
    }
    runtime.setPlayerCount(players);
  }

  function unregisterSocket(ws: WsSocketLike): void {
    if (sockets.delete(ws)) {
      updatePlayerCount();
    }
  }

  function safeSend(ws: WsSocketLike, serialized: string): void {
    if (ws.readyState !== 1) {
      return;
    }
    try {
      ws.send(serialized);
    } catch {
      unregisterSocket(ws);
    }
  }

  const heartbeatTimer =
    heartbeatIntervalMs > 0
      ? setInterval(() => {
          let changed = false;
          for (const [ws, meta] of sockets.entries()) {
            if (!meta.alive) {
              sockets.delete(ws);
              changed = true;
              try {
                if (typeof ws.terminate === 'function') {
                  ws.terminate();
                } else {
                  ws.close?.();
                }
              } catch {
                // Ignore broken socket close failures
              }
              continue;
            }
            meta.alive = false;
            try {
              ws.ping?.();
            } catch {
              sockets.delete(ws);
              changed = true;
            }
          }
          if (changed) {
            updatePlayerCount();
          }
        }, heartbeatIntervalMs)
      : null;
  heartbeatTimer?.unref();

  const unsubscribeRuntime = runtime.subscribe((msg: WsServerMessage) => {
    const serialized = JSON.stringify(msg);
    for (const [ws] of sockets) {
      safeSend(ws, serialized);
    }
  });

  app.addHook('onClose', async () => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
    }
    unsubscribeRuntime();
    sockets.clear();
    runtime.setPlayerCount(0);
  });

  app.get('/', async (_req, reply) => {
    return reply.redirect('/dock');
  });

  app.get('/dock', async (_req, reply) => {
    return reply.sendFile('dock.html');
  });

  app.get('/player', async (_req, reply) => {
    return reply.sendFile('player.html');
  });

  app.get('/api/health', async () => {
    const snap = runtime.getSnapshot();
    const rssMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
    return {
      ok: true,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      sourceState: snap.sourceStatus.state,
      activeProvider: snap.sourceStatus.activeProvider,
      obsConnected: snap.obsConnected,
      queueSize: snap.queue.length,
      playerCount: runtime.getPlayerCount(),
      rssMb,
    };
  });

  app.get('/api/state', async () => {
    return runtime.getSnapshot();
  });

  app.patch('/api/config', async (req, reply) => {
    const parsed = ConfigPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Configuración inválida',
        issues: parsed.error.issues,
      });
    }
    const updated = await runtime.updateConfig(parsed.data);
    return updated;
  });

  app.post('/api/control/:action', async (req, reply) => {
    const params = req.params as { action?: string };
    const action = params.action ?? '';

    if (action === 'test_speech') {
      const body = TestSpeechBodySchema.safeParse(req.body ?? {});
      if (!body.success) {
        return reply.code(400).send({ error: 'Texto inválido' });
      }
      await runtime.speakTestMessage(body.data.text);
      return { ok: true };
    }

    const candidate = {
      ...(isPlainObject(req.body) ? req.body : {}),
      type: action,
    };
    const mapped = WsClientMessageSchema.safeParse(candidate);
    if (!mapped.success) {
      return reply.code(400).send({ error: `Acción no soportada: ${action}` });
    }
    await runtime.handleClientMessage(mapped.data);
    return { ok: true };
  });

  app.get('/api/audio/:id', async (req, reply) => {
    const params = req.params as { id?: string };
    const id = params.id ?? '';
    if (!AUDIO_ID_REGEX.test(id)) {
      return reply.code(400).send({ error: 'ID de audio inválido' });
    }
    const entry = runtime.getAudio(id);
    if (!entry) {
      return reply.code(404).send({ error: 'Audio no disponible o expirado' });
    }
    reply.header('Cache-Control', 'no-store');
    reply.type(entry.mimeType);
    return entry.buffer;
  });

  app.get('/api/voices', async () => {
    if (cachedVoices) {
      return { voices: cachedVoices };
    }
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { listVoices } = await import('edge-tts-universal');
      const remotePromise = listVoices();
      remotePromise.catch(() => undefined);
      const remote = await Promise.race([
        remotePromise,
        new Promise<null>((resolve) => {
          timeoutTimer = setTimeout(() => resolve(null), 4_000);
          timeoutTimer.unref?.();
        }),
      ]);
      if (Array.isArray(remote) && remote.length > 0) {
        cachedVoices = remote
          .filter(
            (v) =>
              v &&
              typeof v.Locale === 'string' &&
              typeof v.ShortName === 'string' &&
              (v.Locale.startsWith('es-') || v.Locale.startsWith('en-')),
          )
          .sort((a, b) => {
            const aEs = a.Locale.startsWith('es-') ? 0 : 1;
            const bEs = b.Locale.startsWith('es-') ? 0 : 1;
            if (aEs !== bEs) {
              return aEs - bEs;
            }
            return a.ShortName.localeCompare(b.ShortName);
          })
          .slice(0, 120)
          .map((v) => ({
            ShortName: v.ShortName,
            FriendlyName: `${v.ShortName} (${v.Gender})`,
            Locale: v.Locale,
          }));
        if (cachedVoices.length > 0) {
          return { voices: cachedVoices };
        }
      }
    } catch {
      // Offline fallback below
    } finally {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
      }
    }
    return { voices: FALLBACK_VOICES };
  });

  app.get('/ws', { websocket: true }, (socket, req) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const role = url.searchParams.get('role') === 'player' ? 'player' : 'dock';
    const ws = socket as unknown as WsSocketLike;
    sockets.set(ws, { role, alive: true });
    updatePlayerCount();

    const snapshotMsg: WsServerMessage = {
      type: 'snapshot',
      payload: runtime.getSnapshot(),
    };
    safeSend(ws, JSON.stringify(snapshotMsg));

    ws.on('pong', () => {
      const meta = sockets.get(ws);
      if (meta) {
        meta.alive = true;
      }
    });

    ws.on('message', (raw) => {
      try {
        const text = Buffer.isBuffer(raw)
          ? raw.toString('utf8')
          : Array.isArray(raw)
            ? Buffer.concat(raw).toString('utf8')
            : raw instanceof ArrayBuffer
              ? Buffer.from(raw).toString('utf8')
              : String(raw);
        const json = JSON.parse(text) as unknown;
        const parsed = WsClientMessageSchema.safeParse(json);
        if (parsed.success) {
          void runtime.handleClientMessage(parsed.data);
        }
      } catch {
        // Ignore malformed client frames
      }
    });

    ws.on('error', () => {
      unregisterSocket(ws);
    });

    ws.on('close', () => {
      unregisterSocket(ws);
    });
  });

  return app;
}
