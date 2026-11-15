import fs from 'node:fs';
import path from 'node:path';
import { ObsBridge } from './obs/obs-bridge.js';
import { RuntimeController } from './pipeline/runtime.js';
import { buildServer } from './server/app.js';
import { ConfigStore } from './shared/db.js';
import { HybridChatSource } from './sources/hybrid-source.js';
import { TtsManager } from './tts/tts-manager.js';

function loadDotEnvIfPresent(): void {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) {
    return;
  }
  try {
    process.loadEnvFile(envPath);
  } catch {
    // Ignore malformed .env file
  }
}

interface CliArgs {
  mockChat: boolean;
  port: number;
  host: string;
  target: string | undefined;
}

function parseArgs(argv: string[]): CliArgs {
  let mockChat = false;
  let port = Number(process.env.PORT ?? 3200);
  let host = process.env.HOST ?? '127.0.0.1';
  let target = process.env.YOUTUBE_TARGET || undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--mock-chat') {
      mockChat = true;
    } else if (arg === '--port' && argv[i + 1]) {
      port = Number(argv[i + 1]);
      i += 1;
    } else if (arg === '--host' && argv[i + 1]) {
      host = argv[i + 1]!;
      i += 1;
    } else if (arg === '--target' && argv[i + 1]) {
      target = argv[i + 1]!;
      i += 1;
    }
  }

  return { mockChat, port, host, target };
}

async function main(): Promise<void> {
  loadDotEnvIfPresent();
  const cli = parseArgs(process.argv.slice(2));
  const dataDir = path.resolve(process.cwd(), process.env.DATA_DIR ?? './data');
  const dbPath = cli.mockChat ? ':memory:' : path.join(dataDir, 'yt-chat-tts.sqlite');

  const configStore = new ConfigStore({
    dbPath,
    envDefaults: {
      target: cli.target ?? '',
      sourceMode: cli.mockChat ? 'mock' : 'auto',
      tts: {
        enabled: true,
        engineMode: 'auto',
        voice: process.env.TTS_VOICE ?? 'es-CO-GonzaloNeural',
        rate: process.env.TTS_RATE ?? '+0%',
        pitch: process.env.TTS_PITCH ?? '+0Hz',
        volume: Number(process.env.TTS_VOLUME ?? 1),
        speakAuthor: true,
        superchatTemplate: '{author} donó {amount}: {text}',
        memberTemplate: 'Nuevo miembro {author}: {text}',
        maxQueueSize: 40,
      },
      obs: {
        enabled: true,
        url: process.env.OBS_WS_URL ?? 'ws://127.0.0.1:4455',
        password: process.env.OBS_WS_PASSWORD ?? '',
        playerInputName: process.env.OBS_PLAYER_INPUT_NAME ?? 'YT Chat TTS Player',
        signalInputName: process.env.OBS_SIGNAL_INPUT_NAME ?? 'YT Chat TTS Signal',
        streamAudioEnabled: false,
      },
    },
  });

  if (cli.target && !cli.mockChat) {
    configStore.updateConfig({ target: cli.target });
  }
  if (cli.mockChat) {
    configStore.updateConfig({ sourceMode: 'mock' });
  }

  const chatSource = new HybridChatSource({
    apiKey: process.env.YOUTUBE_API_KEY,
  });
  const ttsManager = new TtsManager();
  const obsBridge = new ObsBridge();

  const runtime = new RuntimeController({
    configStore,
    chatSource,
    ttsManager,
    obsBridge,
  });

  const server = await buildServer({ runtime });
  await runtime.start();
  await server.listen({ port: cli.port, host: cli.host });

  console.log(`yt-chat-tts escuchando en http://${cli.host}:${cli.port}`);
  console.log(`  Dock OBS:   http://${cli.host}:${cli.port}/dock`);
  console.log(`  Player OBS: http://${cli.host}:${cli.port}/player`);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    await server.close().catch(() => undefined);
    await runtime.stop().catch(() => undefined);
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

void main();
