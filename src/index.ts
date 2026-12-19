import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ObsBridge } from './obs/obs-bridge.js';
import { RuntimeController } from './pipeline/runtime.js';
import { buildServer } from './server/app.js';
import { ConfigStore } from './shared/db.js';
import { parseCliArgs, resolveEnvDefaults } from './shared/schemas.js';
import { HybridChatSource } from './sources/hybrid-source.js';
import { TtsManager } from './tts/tts-manager.js';

function loadDotEnvIfPresent(): void {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) {
    return;
  }
  try {
    process.loadEnvFile(envPath);
  } catch (err) {
    console.warn(
      'Advertencia: no se pudo cargar el archivo .env:',
      err instanceof Error ? err.message : err,
    );
  }
}

export function isMainModule(): boolean {
  if (!process.argv[1]) {
    return false;
  }
  try {
    const scriptPath = fs.realpathSync(process.argv[1]);
    const modulePath = fs.realpathSync(fileURLToPath(import.meta.url));
    return scriptPath === modulePath;
  } catch {
    return false;
  }
}

export async function closeServerWithTimeout(
  server: { close(): Promise<unknown> },
  timeoutMs = 3_000,
): Promise<void> {
  const closePromise = Promise.resolve()
    .then(() => server.close())
    .catch(() => undefined);

  if (!(timeoutMs > 0 && Number.isFinite(timeoutMs))) {
    await closePromise;
    return;
  }

  let closeTimeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      closePromise,
      new Promise<void>((resolve) => {
        closeTimeout = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (closeTimeout !== undefined) {
      clearTimeout(closeTimeout);
    }
  }
}

export async function main(): Promise<void> {
  loadDotEnvIfPresent();
  const rawArgs = process.argv.slice(2);
  const cli = parseCliArgs(rawArgs, process.env);
  const hasExplicitTargetFlag = rawArgs.some(
    (arg) => arg === '--target' || arg.startsWith('--target='),
  );
  const envDefaults = resolveEnvDefaults(process.env);
  const dataDir = path.resolve(process.cwd(), envDefaults.dataDir);
  const dbPath = cli.mockChat ? ':memory:' : path.join(dataDir, 'yt-chat-tts.sqlite');

  const configStore = new ConfigStore({
    dbPath,
    envDefaults: {
      ...envDefaults.config,
      target: cli.target ?? envDefaults.config.target ?? '',
      sourceMode: cli.mockChat ? 'mock' : (envDefaults.config.sourceMode ?? 'auto'),
    },
  });

  if (cli.target && !cli.mockChat) {
    if (hasExplicitTargetFlag || !configStore.getConfig().target) {
      configStore.updateConfig({ target: cli.target });
    }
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
  try {
    await server.listen({ port: cli.port, host: cli.host });
  } catch (err) {
    await server.close().catch(() => undefined);
    await runtime.stop().catch(() => undefined);
    throw err;
  }

  const runtimeStartPromise = runtime.start().catch((err) => {
    console.error('Failed to start runtime controller:', err);
  });

  console.log(`yt-chat-tts escuchando en http://${cli.host}:${cli.port}`);
  console.log(`  Dock OBS:   http://${cli.host}:${cli.port}/dock`);
  console.log(`  Player OBS: http://${cli.host}:${cli.port}/player`);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    await closeServerWithTimeout(server, 3_000);
    await runtime.stop().catch(() => undefined);
    await runtimeStartPromise;
    process.exit(0);
  };

  process.once('SIGINT', () => {
    void shutdown().catch((err) => {
      console.error('Error during SIGINT shutdown:', err instanceof Error ? err.message : err);
      process.exit(1);
    });
  });
  process.once('SIGTERM', () => {
    void shutdown().catch((err) => {
      console.error('Error during SIGTERM shutdown:', err instanceof Error ? err.message : err);
      process.exit(1);
    });
  });
}

if (isMainModule()) {
  void main().catch((err) => {
    console.error('Fatal error during startup:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
