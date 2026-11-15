import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import { listVoices } from 'edge-tts-universal';
import { z } from 'zod';
import type { RuntimeController } from '../pipeline/runtime.js';
import {
  ConfigPatchSchema,
  WsClientMessageSchema,
  type WsServerMessage,
} from '../shared/schemas.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../../public');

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
}

interface WsSocketLike {
  readyState: number;
  send(data: string): void;
  on(event: 'message', listener: (raw: Buffer | ArrayBuffer | Buffer[]) => void): void;
  on(event: 'close', listener: () => void): void;
}

export async function buildServer(options: ServerOptions): Promise<FastifyInstance> {
  const { runtime } = options;
  const app = Fastify({ logger: false });
  const startedAt = Date.now();
  const sockets = new Map<WsSocketLike, 'dock' | 'player'>();

  let cachedVoices: typeof FALLBACK_VOICES | null = null;

  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cross-Origin-Resource-Policy', 'same-origin');
    reply.header('Referrer-Policy', 'no-referrer');
  });

  await app.register(fastifyWebsocket);
  await app.register(fastifyStatic, {
    root: options.publicDir ?? PUBLIC_DIR,
    prefix: '/',
    index: false,
  });

  const unsubscribeRuntime = runtime.subscribe((msg: WsServerMessage) => {
    const serialized = JSON.stringify(msg);
    for (const [ws] of sockets) {
      if (ws.readyState === 1) {
        ws.send(serialized);
      }
    }
  });

  app.addHook('onClose', async () => {
    unsubscribeRuntime();
    sockets.clear();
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

    const mapped = WsClientMessageSchema.safeParse({ type: action });
    if (!mapped.success) {
      return reply.code(400).send({ error: `Acción no soportada: ${action}` });
    }
    await runtime.handleClientMessage(mapped.data);
    return { ok: true };
  });

  app.get('/api/audio/:id', async (req, reply) => {
    const params = req.params as { id?: string };
    const id = params.id ?? '';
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
      const remote = await Promise.race([
        listVoices(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 4_000)),
      ]);
      if (Array.isArray(remote) && remote.length > 0) {
        cachedVoices = remote
          .filter((v) => v.Locale.startsWith('es-') || v.Locale.startsWith('en-'))
          .slice(0, 80)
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
    }
    return { voices: FALLBACK_VOICES };
  });

  app.get('/ws', { websocket: true }, (socket, req) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const role = url.searchParams.get('role') === 'player' ? 'player' : 'dock';
    const ws = socket as unknown as WsSocketLike;
    sockets.set(ws, role);
    updatePlayerCount();

    const snapshotMsg: WsServerMessage = {
      type: 'snapshot',
      payload: runtime.getSnapshot(),
    };
    ws.send(JSON.stringify(snapshotMsg));

    ws.on('message', (raw) => {
      try {
        const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
        const json = JSON.parse(text) as unknown;
        const parsed = WsClientMessageSchema.safeParse(json);
        if (parsed.success) {
          void runtime.handleClientMessage(parsed.data);
        }
      } catch {
        // Ignore malformed client frames
      }
    });

    ws.on('close', () => {
      sockets.delete(ws);
      updatePlayerCount();
    });
  });

  function updatePlayerCount(): void {
    let players = 0;
    for (const role of sockets.values()) {
      if (role === 'player') {
        players += 1;
      }
    }
    runtime.setPlayerCount(players);
  }

  return app;
}
