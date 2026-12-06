import { describe, expect, it, vi } from 'vitest';
import { isMainModule } from '../src/index.js';
import { ConfigStore } from '../src/shared/db.js';
import {
  AppConfigSchema,
  cleanEnvString,
  ConfigPatchSchema,
  parseCliArgs,
  parsePort,
  redactAppConfig,
  resolveEnvDefaults,
  WsClientMessageSchema,
  type WsServerMessage,
} from '../src/shared/schemas.js';

describe('Port and CLI argument parsing', () => {
  it('parses valid port strings, boundaries and numeric types', () => {
    expect(parsePort('3200', 'PORT')).toBe(3200);
    expect(parsePort(3200, 'PORT')).toBe(3200);
    expect(parsePort('1', 'PORT')).toBe(1);
    expect(parsePort('65535', 'PORT')).toBe(65535);
    expect(parsePort('  8080  ', 'PORT')).toBe(8080);
  });

  it('uses fallback for undefined, null or whitespace when fallback is provided', () => {
    expect(parsePort(undefined, 'PORT', 3200)).toBe(3200);
    expect(parsePort(null, 'PORT', 3200)).toBe(3200);
    expect(parsePort('', 'PORT', 3200)).toBe(3200);
    expect(parsePort('   ', 'PORT', 3200)).toBe(3200);
  });

  it('throws when port is missing or empty without fallback', () => {
    expect(() => parsePort(undefined, '--port')).toThrow('requires a valid port number');
    expect(() => parsePort('', '--port')).toThrow('requires a valid port number');
    expect(() => parsePort('   ', '--port')).toThrow('requires a valid port number');
  });

  it('throws when port is out of range or not a valid positive integer', () => {
    expect(() => parsePort('0', 'PORT')).toThrow('must be between 1 and 65535');
    expect(() => parsePort('65536', 'PORT')).toThrow('must be between 1 and 65535');
    expect(() => parsePort('-1', 'PORT')).toThrow('must be an integer between 1 and 65535');
    expect(() => parsePort('abc', 'PORT')).toThrow('must be an integer between 1 and 65535');
    expect(() => parsePort('3200.5', 'PORT')).toThrow('must be an integer between 1 and 65535');
  });

  it('parses default CLI args and respects environment variables', () => {
    const defaults = parseCliArgs([], {});
    expect(defaults).toEqual({
      mockChat: false,
      port: 3200,
      host: '127.0.0.1',
      target: undefined,
    });

    const withEnv = parseCliArgs([], {
      PORT: '8080',
      HOST: '0.0.0.0',
      YOUTUBE_TARGET: 'https://youtube.com/watch?v=demo',
    });
    expect(withEnv.port).toBe(8080);
    expect(withEnv.host).toBe('0.0.0.0');
    expect(withEnv.target).toBe('https://youtube.com/watch?v=demo');
  });

  it('throws when PORT in environment is invalid', () => {
    expect(() => parseCliArgs([], { PORT: 'invalid' })).toThrow(
      'PORT must be an integer between 1 and 65535',
    );
    expect(() => parseCliArgs([], { PORT: '70000' })).toThrow('PORT must be between 1 and 65535');
  });

  it('parses CLI flags with separated values or equal sign', () => {
    const args1 = parseCliArgs(['--mock-chat', '--port', '4000', '--host', 'localhost']);
    expect(args1.mockChat).toBe(true);
    expect(args1.port).toBe(4000);
    expect(args1.host).toBe('localhost');

    const args2 = parseCliArgs(['--port=5000', '--host=192.168.1.1', '--target=test-stream']);
    expect(args2.port).toBe(5000);
    expect(args2.host).toBe('192.168.1.1');
    expect(args2.target).toBe('test-stream');
  });

  it('throws on malformed or missing CLI flag values', () => {
    expect(() => parseCliArgs(['--port'])).toThrow('Flag --port requires a value');
    expect(() => parseCliArgs(['--port', '--mock-chat'])).toThrow('Flag --port requires a value');
    expect(() => parseCliArgs(['--port='])).toThrow('requires a valid port number');
    expect(() => parseCliArgs(['--port', '0'])).toThrow('must be between 1 and 65535');
    expect(() => parseCliArgs(['--host'])).toThrow('Flag --host requires a value');
    expect(() => parseCliArgs(['--host', '   '])).toThrow('Flag --host requires a non-empty value');
    expect(() => parseCliArgs(['--host='])).toThrow('Flag --host requires a non-empty value');
    expect(() => parseCliArgs(['--target'])).toThrow('Flag --target requires a value');
    expect(() => parseCliArgs(['--target', '   '])).toThrow(
      'Flag --target requires a non-empty value',
    );
    expect(() => parseCliArgs(['--target='])).toThrow('Flag --target requires a non-empty value');
  });
});

describe('Environment defaults resolution and sanitization', () => {
  it('cleans empty and whitespace-only strings', () => {
    expect(cleanEnvString(undefined)).toBeUndefined();
    expect(cleanEnvString('')).toBeUndefined();
    expect(cleanEnvString('   ')).toBeUndefined();
    expect(cleanEnvString('  valid  ')).toBe('valid');
  });

  it('handles TTS_VOLUME edge cases correctly', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Empty / whitespace should default to 1, avoiding Number("") -> 0
    expect(resolveEnvDefaults({ TTS_VOLUME: '' }).tts.volume).toBe(1);
    expect(resolveEnvDefaults({ TTS_VOLUME: '   ' }).tts.volume).toBe(1);
    expect(resolveEnvDefaults({}).tts.volume).toBe(1);

    // Literal 0 is valid and must be 0
    expect(resolveEnvDefaults({ TTS_VOLUME: '0' }).tts.volume).toBe(0);
    expect(resolveEnvDefaults({ TTS_VOLUME: '0.0' }).tts.volume).toBe(0);

    // Valid intermediate numbers
    expect(resolveEnvDefaults({ TTS_VOLUME: '0.45' }).tts.volume).toBe(0.45);
    expect(resolveEnvDefaults({ TTS_VOLUME: '1' }).tts.volume).toBe(1);

    // Invalid values emit warning and fallback to 1
    expect(resolveEnvDefaults({ TTS_VOLUME: 'abc' }).tts.volume).toBe(1);
    expect(resolveEnvDefaults({ TTS_VOLUME: '-0.5' }).tts.volume).toBe(1);
    expect(resolveEnvDefaults({ TTS_VOLUME: '1.5' }).tts.volume).toBe(1);
    expect(warnSpy).toHaveBeenCalled();

    warnSpy.mockRestore();
  });

  it('inherits schema defaults when TTS_VOICE is empty or whitespace', () => {
    const defaults = resolveEnvDefaults({ TTS_VOICE: '   ' });
    expect(defaults.tts.voice).toBeUndefined();

    const store = new ConfigStore({
      dbPath: ':memory:',
      envDefaults: defaults.config,
    });
    expect(store.getConfig().tts.voice).toBe('es-CO-GonzaloNeural');
    store.close();
  });

  it('validates TTS_RATE and TTS_PITCH with safe fallbacks and warnings', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const valid = resolveEnvDefaults({
      TTS_RATE: '+15%',
      TTS_PITCH: '-3Hz',
    });
    expect(valid.tts.rate).toBe('+15%');
    expect(valid.tts.pitch).toBe('-3Hz');

    const invalid = resolveEnvDefaults({
      TTS_RATE: 'fast',
      TTS_PITCH: '10Hz',
    });
    expect(invalid.tts.rate).toBeUndefined();
    expect(invalid.tts.pitch).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(2);

    const store = new ConfigStore({
      dbPath: ':memory:',
      envDefaults: invalid.config,
    });
    const config = store.getConfig();
    expect(config.tts.rate).toBe('+0%');
    expect(config.tts.pitch).toBe('+0Hz');
    store.close();

    warnSpy.mockRestore();
  });
});

describe('ConfigStore password retention and explicit deletion', () => {
  it('preserves existing obs.password when update provides empty string or undefined', () => {
    const store = new ConfigStore({
      dbPath: ':memory:',
      envDefaults: {
        obs: {
          enabled: true,
          url: 'ws://127.0.0.1:4455',
          password: 'initial-secret-token',
          playerInputName: 'Player',
          signalInputName: 'Signal',
          streamAudioEnabled: false,
        },
      },
    });

    expect(store.getConfig().obs.password).toBe('initial-secret-token');

    // Updating unrelated setting preserves password
    const afterTtsUpdate = store.updateConfig({ tts: { volume: 0.8 } });
    expect(afterTtsUpdate.obs.password).toBe('initial-secret-token');
    expect(store.getConfig().obs.password).toBe('initial-secret-token');

    // Updating obs with empty password preserves existing password
    const afterEmptyObs = store.updateConfig({ obs: { password: '' } });
    expect(afterEmptyObs.obs.password).toBe('initial-secret-token');
    expect(store.getConfig().obs.password).toBe('initial-secret-token');

    // Updating obs with undefined password preserves existing password
    const afterUndefinedObs = store.updateConfig({ obs: { url: 'ws://127.0.0.1:4456' } });
    expect(afterUndefinedObs.obs.password).toBe('initial-secret-token');
    expect(afterUndefinedObs.obs.url).toBe('ws://127.0.0.1:4456');

    store.close();
  });

  it('updates obs.password when non-empty string is provided', () => {
    const store = new ConfigStore({
      dbPath: ':memory:',
      envDefaults: {
        obs: {
          enabled: true,
          url: 'ws://127.0.0.1:4455',
          password: 'old-secret',
          playerInputName: 'Player',
          signalInputName: 'Signal',
          streamAudioEnabled: false,
        },
      },
    });

    const updated = store.updateConfig({ obs: { password: 'brand-new-secret' } });
    expect(updated.obs.password).toBe('brand-new-secret');
    expect(store.getConfig().obs.password).toBe('brand-new-secret');

    store.close();
  });

  it('clears obs.password when clearPassword is true', () => {
    const store = new ConfigStore({
      dbPath: ':memory:',
      envDefaults: {
        obs: {
          enabled: true,
          url: 'ws://127.0.0.1:4455',
          password: 'must-be-cleared',
          playerInputName: 'Player',
          signalInputName: 'Signal',
          streamAudioEnabled: false,
        },
      },
    });

    const cleared = store.updateConfig({ obs: { clearPassword: true } });
    expect(cleared.obs.password).toBe('');
    expect(store.getConfig().obs.password).toBe('');

    store.close();
  });

  it('preserves omitted tts, filters, and obs fields across partial ConfigPatch updates', () => {
    const parsedPatch = ConfigPatchSchema.parse({ tts: { speakAuthor: false } });
    expect(parsedPatch.tts).toEqual({ speakAuthor: false });
    expect(Object.keys(parsedPatch.tts ?? {})).toEqual(['speakAuthor']);

    const store = new ConfigStore({
      dbPath: ':memory:',
      envDefaults: {
        tts: {
          volume: 0.4,
          voice: 'es-MX-JorgeNeural',
          rate: '+15%',
          maxQueueSize: 12,
        },
        filters: {
          blockedWords: ['palabrota'],
          cooldownMs: 9_000,
          readMembersOnly: true,
        },
        obs: {
          enabled: false,
          url: 'ws://192.168.1.50:4455',
          playerInputName: 'CustomPlayer',
          signalInputName: 'CustomSignal',
          streamAudioEnabled: true,
        },
      },
    });

    store.updateConfig({ filters: { blockedUsers: ['Spammer'] } });
    store.updateConfig({ tts: { speakAuthor: false } });
    const afterObsPatch = store.updateConfig({ obs: { streamAudioEnabled: false } });

    expect(afterObsPatch.tts.volume).toBe(0.4);
    expect(afterObsPatch.tts.voice).toBe('es-MX-JorgeNeural');
    expect(afterObsPatch.tts.rate).toBe('+15%');
    expect(afterObsPatch.tts.maxQueueSize).toBe(12);
    expect(afterObsPatch.tts.speakAuthor).toBe(false);

    expect(afterObsPatch.filters.blockedUsers).toEqual(['Spammer']);
    expect(afterObsPatch.filters.blockedWords).toEqual(['palabrota']);
    expect(afterObsPatch.filters.cooldownMs).toBe(9_000);
    expect(afterObsPatch.filters.readMembersOnly).toBe(true);

    expect(afterObsPatch.obs.enabled).toBe(false);
    expect(afterObsPatch.obs.url).toBe('ws://192.168.1.50:4455');
    expect(afterObsPatch.obs.playerInputName).toBe('CustomPlayer');
    expect(afterObsPatch.obs.signalInputName).toBe('CustomSignal');
    expect(afterObsPatch.obs.streamAudioEnabled).toBe(false);

    expect(() => ConfigPatchSchema.parse({ tts: { voice: '   ' } })).toThrow();
    expect(() => ConfigPatchSchema.parse({ obs: { playerInputName: '   ' } })).toThrow();
    expect(() => ConfigPatchSchema.parse({ filters: { blockedUsers: ['   '] } })).toThrow();
    expect(() => ConfigPatchSchema.parse({ filters: { blockedWords: ['  '] } })).toThrow();

    store.close();
  });

  it('recovers valid persisted settings when SQLite contains a legacy or partially invalid field', async () => {
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const { DatabaseSync } = await import('node:sqlite');

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yt-cfg-recover-'));
    const dbPath = path.join(tmpDir, 'test.sqlite');
    try {
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(
        'app_config',
        JSON.stringify({
          target: '@SavedChannel',
          sourceMode: 'innertube',
          tts: { voice: 'es-MX-JorgeNeural', rate: 'invalid-rate', volume: 0.7 },
          filters: {
            blockedUsers: ['Nightbot', '   ', 'TrollUser'],
            blockedWords: ['  ', 'spamword'],
          },
          obs: {
            url: 'http://invalid-scheme',
            password: 'keep-this-obs-password',
            playerInputName: 'My OBS Player',
          },
        }),
        new Date().toISOString(),
      );
      db.close();

      const store = new ConfigStore({ dbPath });
      const recovered = store.getConfig();
      expect(recovered.target).toBe('@SavedChannel');
      expect(recovered.sourceMode).toBe('innertube');
      expect(recovered.tts.voice).toBe('es-MX-JorgeNeural');
      expect(recovered.tts.volume).toBe(0.7);
      expect(recovered.tts.rate).toBe('+0%');
      expect(recovered.filters.blockedUsers).toEqual(['Nightbot', 'TrollUser']);
      expect(recovered.filters.blockedWords).toEqual(['spamword']);
      expect(recovered.obs.password).toBe('keep-this-obs-password');
      expect(recovered.obs.playerInputName).toBe('My OBS Player');
      expect(recovered.obs.url).toBe('ws://127.0.0.1:4455');
      store.close();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('redactAppConfig and security sanitization', () => {
  it('strips obs.password and indicates hasObsPassword accurately', () => {
    const rawConfig = AppConfigSchema.parse({
      obs: {
        password: 'super-sensitive-secret',
      },
    });

    const redacted = redactAppConfig(rawConfig);
    expect('password' in redacted.obs).toBe(false);
    expect(redacted.hasObsPassword).toBe(true);
    expect(redacted.obs.url).toBe('ws://127.0.0.1:4455');

    const emptyPassConfig = AppConfigSchema.parse({
      obs: {
        password: '',
      },
    });

    const redactedEmpty = redactAppConfig(emptyPassConfig);
    expect('password' in redactedEmpty.obs).toBe(false);
    expect(redactedEmpty.hasObsPassword).toBe(false);
  });
});

describe('WebSocket message schemas', () => {
  it('validates player_status server message format', () => {
    const msg: WsServerMessage = {
      type: 'player_status',
      payload: { playerCount: 2 },
    };
    expect(msg.type).toBe('player_status');
    expect(msg.payload.playerCount).toBe(2);
  });

  it('validates mute_user client messages with and without authorId', () => {
    const validWithId = WsClientMessageSchema.safeParse({
      type: 'mute_user',
      authorName: 'SpamUser',
      authorId: 'channel-123',
    });
    expect(validWithId.success).toBe(true);
    if (validWithId.success) {
      expect(validWithId.data).toEqual({
        type: 'mute_user',
        authorName: 'SpamUser',
        authorId: 'channel-123',
      });
    }

    const validWithoutId = WsClientMessageSchema.safeParse({
      type: 'mute_user',
      authorName: 'TrollName',
    });
    expect(validWithoutId.success).toBe(true);

    const invalidEmptyName = WsClientMessageSchema.safeParse({
      type: 'mute_user',
      authorName: '',
    });
    expect(invalidEmptyName.success).toBe(false);

    const invalidWhitespaceName = WsClientMessageSchema.safeParse({
      type: 'mute_user',
      authorName: '   ',
    });
    expect(invalidWhitespaceName.success).toBe(false);

    const invalidMissingName = WsClientMessageSchema.safeParse({
      type: 'mute_user',
    });
    expect(invalidMissingName.success).toBe(false);

    expect(WsClientMessageSchema.safeParse({ type: 'reconnect_source' }).success).toBe(true);
  });

  it('validates OBS_WS_URL in env defaults and rejects non-ws URLs in schema', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const invalidEnv = resolveEnvDefaults({ OBS_WS_URL: 'http://127.0.0.1:4455' });
    expect(invalidEnv.obs.url).toBeUndefined();
    expect(warnSpy).toHaveBeenCalled();

    const validEnv = resolveEnvDefaults({ OBS_WS_URL: '  wss://obs.local:4455  ' });
    expect(validEnv.obs.url).toBe('wss://obs.local:4455');

    expect(() => AppConfigSchema.parse({ obs: { url: 'not-a-ws-url' } })).toThrow();
    warnSpy.mockRestore();
  });
});

describe('Startup main module detection', () => {
  it('evaluates isMainModule to false when imported inside unit tests', () => {
    expect(isMainModule()).toBe(false);
  });
});
