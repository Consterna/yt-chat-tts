import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AppConfigSchema,
  ConfigPatchSchema,
  type AppConfig,
  type ConfigPatch,
  type DeepPartial,
} from './schemas.js';

function omitUndefined<T extends Record<string, unknown>>(obj: T | undefined): Partial<T> {
  if (!obj) {
    return {};
  }
  const clean: Partial<T> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      clean[key as keyof T] = value as T[keyof T];
    }
  }
  return clean;
}

const CONFIG_KEY = 'app_config';

export interface ConfigStoreOptions {
  dbPath: string;
  envDefaults?: DeepPartial<AppConfig>;
}

/**
 * Lightweight SQLite WAL store for runtime settings with schema-validated merge updates.
 */
export class ConfigStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(options: ConfigStoreOptions) {
    if (options.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(options.dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(options.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    const existing = this.readRawConfig();
    if (!existing) {
      const initial = AppConfigSchema.parse(options.envDefaults ?? {});
      this.writeRawConfig(initial);
    }
  }

  getConfig(): AppConfig {
    const raw = this.readRawConfig();
    if (!raw) {
      return AppConfigSchema.parse({});
    }
    const parsed = AppConfigSchema.safeParse(raw);
    return parsed.success ? parsed.data : AppConfigSchema.parse({});
  }

  updateConfig(patch: ConfigPatch): AppConfig {
    const validatedPatch = ConfigPatchSchema.parse(patch);
    const current = this.getConfig();

    let nextObs = current.obs;
    if (validatedPatch.obs) {
      const { clearPassword, password, ...restObs } = validatedPatch.obs;
      let nextPassword = current.obs.password;
      if (clearPassword === true) {
        nextPassword = '';
      } else if (typeof password === 'string' && password.length > 0) {
        nextPassword = password;
      }
      nextObs = {
        ...current.obs,
        ...omitUndefined(restObs),
        password: nextPassword,
      };
    }

    const merged = AppConfigSchema.parse({
      target: validatedPatch.target ?? current.target,
      sourceMode: validatedPatch.sourceMode ?? current.sourceMode,
      tts: { ...current.tts, ...omitUndefined(validatedPatch.tts) },
      filters: { ...current.filters, ...omitUndefined(validatedPatch.filters) },
      obs: nextObs,
    });
    this.writeRawConfig(merged);
    return merged;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.db.close();
  }

  private readRawConfig(): unknown {
    const stmt = this.db.prepare('SELECT value FROM settings WHERE key = ?');
    const row = stmt.get(CONFIG_KEY) as { value?: string } | undefined;
    if (!row?.value) {
      return null;
    }
    try {
      return JSON.parse(row.value) as unknown;
    } catch {
      return null;
    }
  }

  private writeRawConfig(config: AppConfig): void {
    const stmt = this.db.prepare(`
      INSERT INTO settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at;
    `);
    stmt.run(CONFIG_KEY, JSON.stringify(config), new Date().toISOString());
  }
}
