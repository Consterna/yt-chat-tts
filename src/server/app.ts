import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RuntimeController } from '../pipeline/runtime.js';
import {
  ConfigPatchSchema,
  WsClientMessageSchema,
  type WsServerMessage,
} from '../shared/schemas.js';
import { listEdgeVoices } from '../tts/edge-tts-provider.js';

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
  listVoicesFn?: typeof listEdgeVoices;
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

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) {
    return true;
  }
  const lower = addr.trim().toLowerCase();
  return (
    lower === '::1' ||
    lower === '::ffff:127.0.0.1' ||
    /^127(?:\.\d{1,3}){3}$/.test(lower) ||
    /^::ffff:127(?:\.\d{1,3}){3}$/.test(lower)
  );
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower === '[::1]' ||
    lower === '::1' ||
    /^127(?:\.\d{1,3}){3}$/.test(lower)
  );
}

function validateHostHeader(
  req: FastifyRequest,
): { ok: true; hostHeader: string } | { ok: false; reason: string } {
  const rawHost = req.headers.host;
  if (typeof rawHost !== 'string' || !rawHost.trim()) {
    return { ok: false, reason: 'Encabezado Host requerido' };
  }
  const hostHeader = rawHost.trim();
  if (hostHeader.includes('/') || hostHeader.includes('\\') || /\s/.test(hostHeader)) {
    return { ok: false, reason: 'Encabezado Host inválido' };
  }
  let hostUrl: URL;
  try {
    hostUrl = new URL(`http://${hostHeader}`);
  } catch {
    return { ok: false, reason: 'Encabezado Host inválido' };
  }
  if (
    hostUrl.pathname !== '/' ||
    hostUrl.search !== '' ||
    hostUrl.hash !== '' ||
    hostUrl.username !== '' ||
    hostUrl.password !== ''
  ) {
    return { ok: false, reason: 'Encabezado Host inválido' };
  }
  if (isLoopbackAddress(req.socket?.localAddress) && !isLoopbackHostname(hostUrl.hostname)) {
    return { ok: false, reason: 'Host no permitido para este servidor local' };
  }
  return { ok: true, hostHeader };
}

function validateOriginAndFetchSite(
  req: FastifyRequest,
): { ok: true } | { ok: false; reason: string } {
  const hostCheck = validateHostHeader(req);
  if (!hostCheck.ok) {
    return hostCheck;
  }
  const { hostHeader } = hostCheck;

  const rawFetchSite = req.headers['sec-fetch-site'];
  if (rawFetchSite !== undefined) {
    if (typeof rawFetchSite !== 'string') {
      return { ok: false, reason: 'Encabezado Sec-Fetch-Site inválido' };
    }
    const fetchSite = rawFetchSite.trim().toLowerCase();
    if (!fetchSite || (fetchSite !== 'same-origin' && fetchSite !== 'none')) {
      return { ok: false, reason: 'Solicitud cross-site bloqueada' };
    }
  }

  const rawOrigin = req.headers.origin;
  if (rawOrigin !== undefined) {
    if (typeof rawOrigin !== 'string') {
      return { ok: false, reason: 'Encabezado Origin inválido' };
    }
    const origin = rawOrigin.trim();
    if (!origin) {
      return { ok: false, reason: 'Encabezado Origin vacío no permitido' };
    }
    if (origin.toLowerCase() === 'null') {
      return { ok: false, reason: 'Origen nulo no permitido' };
    }
    if (origin.includes('\\') || /\s/.test(origin)) {
      return { ok: false, reason: 'Formato de encabezado Origin inválido' };
    }
    let originUrl: URL;
    try {
      originUrl = new URL(origin);
    } catch {
      return { ok: false, reason: 'Encabezado Origin inválido' };
    }
    const expectedProtocol = req.protocol === 'https' ? 'https:' : 'http:';
    if (originUrl.protocol !== expectedProtocol) {
      return { ok: false, reason: 'Esquema de origen no permitido' };
    }
    if (
      originUrl.pathname !== '/' ||
      originUrl.search !== '' ||
      originUrl.hash !== '' ||
      originUrl.username !== '' ||
      originUrl.password !== '' ||
      origin.endsWith('/')
    ) {
      return { ok: false, reason: 'Formato de encabezado Origin inválido' };
    }
    const expectedUrl = new URL(`${expectedProtocol}//${hostHeader}`);
    if (originUrl.origin.toLowerCase() !== expectedUrl.origin.toLowerCase()) {
      return { ok: false, reason: 'Origen no permitido para este host local' };
    }
  }

  return { ok: true };
}

function validateJsonContentType(
  req: FastifyRequest,
  allowEmptyNonBrowserPost: boolean,
): { ok: true } | { ok: false; reason: string } {
  const rawCt = req.headers['content-type'];
  if (rawCt !== undefined) {
    if (typeof rawCt !== 'string') {
      return { ok: false, reason: 'Se requiere Content-Type: application/json' };
    }
    const mediaType = rawCt.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    if (mediaType === 'application/json') {
      return { ok: true };
    }
    return { ok: false, reason: 'Se requiere Content-Type: application/json' };
  }

  if (!allowEmptyNonBrowserPost) {
    return { ok: false, reason: 'Se requiere Content-Type: application/json' };
  }

  const rawContentLength = req.headers['content-length'];
  const parsedContentLength = rawContentLength !== undefined ? Number(rawContentLength) : 0;
  const hasBody =
    (rawContentLength !== undefined &&
      (!Number.isFinite(parsedContentLength) || parsedContentLength > 0)) ||
    req.headers['transfer-encoding'] !== undefined;
  const hasBrowserHeaders =
    req.headers.origin !== undefined ||
    req.headers['sec-fetch-site'] !== undefined ||
    req.headers['sec-fetch-mode'] !== undefined ||
    req.headers['sec-fetch-dest'] !== undefined ||
    req.headers.referer !== undefined;

  if (hasBody || hasBrowserHeaders) {
    return { ok: false, reason: 'Se requiere Content-Type: application/json' };
  }

  return { ok: true };
}

export async function buildServer(options: ServerOptions): Promise<FastifyInstance> {
  const { runtime } = options;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30_000;
  const listVoicesFn = options.listVoicesFn ?? listEdgeVoices;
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

  // Register Host guard AFTER fastifyWebsocket so req.ws is marked first and rejected WS upgrades tear down cleanly.
  app.addHook('onRequest', async (req, reply) => {
    const hostCheck = validateHostHeader(req);
    if (!hostCheck.ok) {
      return reply.code(403).send({ error: hostCheck.reason });
    }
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

  app.patch(
    '/api/config',
    {
      onRequest: async (req, reply) => {
        const originCheck = validateOriginAndFetchSite(req);
        if (!originCheck.ok) {
          return reply.code(403).send({ error: originCheck.reason });
        }
        const ctCheck = validateJsonContentType(req, false);
        if (!ctCheck.ok) {
          return reply.code(415).send({ error: ctCheck.reason });
        }
      },
    },
    async (req, reply) => {
      const parsed = ConfigPatchSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Configuración inválida',
          issues: parsed.error.issues,
        });
      }
      const updated = await runtime.updateConfig(parsed.data);
      return updated;
    },
  );

  app.post(
    '/api/control/:action',
    {
      onRequest: async (req, reply) => {
        const originCheck = validateOriginAndFetchSite(req);
        if (!originCheck.ok) {
          return reply.code(403).send({ error: originCheck.reason });
        }
        const ctCheck = validateJsonContentType(req, true);
        if (!ctCheck.ok) {
          return reply.code(415).send({ error: ctCheck.reason });
        }
      },
    },
    async (req, reply) => {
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
    },
  );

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
    try {
      const remote = await listVoicesFn({ timeoutMs: 4_000 });
      if (Array.isArray(remote) && remote.length > 0) {
        const mapped = remote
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
            FriendlyName: v.Gender ? `${v.ShortName} (${v.Gender})` : v.ShortName,
            Locale: v.Locale,
          }));
        if (mapped.length > 0) {
          cachedVoices = mapped;
          return { voices: cachedVoices };
        }
      }
    } catch {
      // Offline fallback below
    }
    return { voices: FALLBACK_VOICES };
  });

  app.get(
    '/ws',
    {
      websocket: true,
      onRequest: async (req, reply) => {
        const originCheck = validateOriginAndFetchSite(req);
        if (!originCheck.ok) {
          return reply.code(403).send({ error: originCheck.reason });
        }
      },
    },
    (socket, req) => {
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
            void runtime.handleClientMessage(parsed.data).catch((err) => {
              const detail = err instanceof Error ? err.message : String(err);
              console.error(`[ws] Error al procesar "${parsed.data.type}":`, detail);
              const errToast: WsServerMessage = {
                type: 'toast',
                payload: {
                  level: 'error',
                  message: `Error al procesar comando (${parsed.data.type}): ${detail}`,
                },
              };
              safeSend(ws, JSON.stringify(errToast));
            });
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
    },
  );

  return app;
}
