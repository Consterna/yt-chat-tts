import { z } from 'zod';

export const ChatMessageKindSchema = z.enum([
  'text',
  'superchat',
  'supersticker',
  'membership',
  'gift_membership',
]);
export type ChatMessageKind = z.infer<typeof ChatMessageKindSchema>;

export const ChatPrioritySchema = z.enum(['superchat', 'member', 'normal']);
export type ChatPriority = z.infer<typeof ChatPrioritySchema>;

export const ChatSourceNameSchema = z.enum(['innertube', 'grpc', 'mock']);
export type ChatSourceName = z.infer<typeof ChatSourceNameSchema>;

export const SourceModeSchema = z.enum(['auto', 'innertube', 'grpc', 'mock']);
export type SourceMode = z.infer<typeof SourceModeSchema>;

export const ChatEventSchema = z.object({
  id: z.string().min(1),
  source: ChatSourceNameSchema,
  kind: ChatMessageKindSchema,
  priority: ChatPrioritySchema,
  authorId: z.string(),
  authorName: z.string().min(1),
  isOwner: z.boolean(),
  isModerator: z.boolean(),
  isMember: z.boolean(),
  isVerified: z.boolean(),
  text: z.string(),
  amountDisplay: z.string().optional(),
  amountMicros: z.number().nonnegative().optional(),
  currency: z.string().optional(),
  memberMonths: z.number().int().positive().optional(),
  isMilestone: z.boolean().optional(),
  publishedAt: z.string(),
});
export type ChatEvent = z.infer<typeof ChatEventSchema>;

const TtsSettingsShape = {
  enabled: z.boolean(),
  engineMode: z.enum(['auto', 'edge', 'sapi']),
  voice: z.string().trim().min(1),
  rate: z.string().regex(/^[+-]\d+%$/),
  pitch: z.string().regex(/^[+-]\d+Hz$/),
  volume: z.number().min(0).max(1),
  speakAuthor: z.boolean(),
  superchatTemplate: z.string().trim().min(1).max(200),
  memberTemplate: z.string().trim().min(1).max(200),
  giftMembershipTemplate: z.string().trim().min(1).max(200),
  maxQueueSize: z.number().int().min(1).max(200),
};

export const TtsSettingsSchema = z.object({
  enabled: TtsSettingsShape.enabled.default(true),
  engineMode: TtsSettingsShape.engineMode.default('auto'),
  voice: TtsSettingsShape.voice.default('es-CO-GonzaloNeural'),
  rate: TtsSettingsShape.rate.default('+0%'),
  pitch: TtsSettingsShape.pitch.default('+0Hz'),
  volume: TtsSettingsShape.volume.default(1),
  speakAuthor: TtsSettingsShape.speakAuthor.default(true),
  superchatTemplate: TtsSettingsShape.superchatTemplate.default('{author} donó {amount}: {text}'),
  memberTemplate: TtsSettingsShape.memberTemplate.default('Nuevo miembro {author}: {text}'),
  giftMembershipTemplate: TtsSettingsShape.giftMembershipTemplate.default('{author}: {text}'),
  maxQueueSize: TtsSettingsShape.maxQueueSize.default(40),
});
export type TtsSettings = z.infer<typeof TtsSettingsSchema>;

const FilterSettingsShape = {
  maxLength: z.number().int().min(20).max(500),
  stripUrls: z.boolean(),
  maxEmojiCount: z.number().int().min(0).max(50),
  maxCapsRatio: z.number().min(0.1).max(1),
  minCapsLength: z.number().int().min(4).max(100),
  blockedUsers: z.array(z.string().trim().min(1)),
  blockedWords: z.array(z.string().trim().min(1)),
  cooldownMs: z.number().int().min(0).max(120_000),
  ignoreBotCommands: z.boolean(),
  ignoreOwner: z.boolean(),
  readMembersOnly: z.boolean(),
};

export const FilterSettingsSchema = z.object({
  maxLength: FilterSettingsShape.maxLength.default(180),
  stripUrls: FilterSettingsShape.stripUrls.default(true),
  maxEmojiCount: FilterSettingsShape.maxEmojiCount.default(6),
  maxCapsRatio: FilterSettingsShape.maxCapsRatio.default(0.75),
  minCapsLength: FilterSettingsShape.minCapsLength.default(8),
  blockedUsers: FilterSettingsShape.blockedUsers.default([
    'Nightbot',
    'StreamElements',
    'Streamlabs',
  ]),
  blockedWords: FilterSettingsShape.blockedWords.default([]),
  cooldownMs: FilterSettingsShape.cooldownMs.default(4_000),
  ignoreBotCommands: FilterSettingsShape.ignoreBotCommands.default(true),
  ignoreOwner: FilterSettingsShape.ignoreOwner.default(false),
  readMembersOnly: FilterSettingsShape.readMembersOnly.default(false),
});
export type FilterSettings = z.infer<typeof FilterSettingsSchema>;

const ObsSettingsShape = {
  enabled: z.boolean(),
  url: z
    .string()
    .trim()
    .min(1)
    .regex(/^wss?:\/\/\S+$/i, 'OBS WebSocket URL must start with ws:// or wss://'),
  password: z.string(),
  playerInputName: z.string().trim().min(1),
  signalInputName: z.string().trim().min(1),
  streamAudioEnabled: z.boolean(),
};

export const ObsSettingsSchema = z.object({
  enabled: ObsSettingsShape.enabled.default(true),
  url: ObsSettingsShape.url.default('ws://127.0.0.1:4455'),
  password: ObsSettingsShape.password.default(''),
  playerInputName: ObsSettingsShape.playerInputName.default('YT Chat TTS Player'),
  signalInputName: ObsSettingsShape.signalInputName.default('YT Chat TTS Signal'),
  streamAudioEnabled: ObsSettingsShape.streamAudioEnabled.default(false),
});
export type ObsSettings = z.infer<typeof ObsSettingsSchema>;

export const ObsSettingsPatchSchema = z.object(ObsSettingsShape).partial().extend({
  clearPassword: z.boolean().optional(),
});
export type ObsSettingsPatch = z.infer<typeof ObsSettingsPatchSchema>;

export type PublicObsSettings = Omit<ObsSettings, 'password'> & { password?: never };
export type PublicAppConfig = Omit<AppConfig, 'obs'> & {
  obs: PublicObsSettings;
  hasObsPassword: boolean;
};

export function redactAppConfig(config: AppConfig): PublicAppConfig {
  const { password, ...obsPublic } = config.obs;
  return {
    ...config,
    obs: obsPublic,
    hasObsPassword: Boolean(password && password.length > 0),
  };
}

export const AppConfigSchema = z.object({
  target: z.string().default(''),
  sourceMode: SourceModeSchema.default('auto'),
  tts: TtsSettingsSchema.default(() => TtsSettingsSchema.parse({})),
  filters: FilterSettingsSchema.default(() => FilterSettingsSchema.parse({})),
  obs: ObsSettingsSchema.default(() => ObsSettingsSchema.parse({})),
});
export type AppConfig = z.infer<typeof AppConfigSchema>;

export const ConfigPatchSchema = z.object({
  target: z.string().optional(),
  sourceMode: SourceModeSchema.optional(),
  tts: z.object(TtsSettingsShape).partial().optional(),
  filters: z.object(FilterSettingsShape).partial().optional(),
  obs: ObsSettingsPatchSchema.optional(),
});
export type ConfigPatch = z.infer<typeof ConfigPatchSchema>;

export const SourceStateSchema = z.enum([
  'disconnected',
  'connecting',
  'connected',
  'reconnecting',
  'fallback',
  'error',
]);
export type SourceState = z.infer<typeof SourceStateSchema>;

export interface SourceStatus {
  state: SourceState;
  activeProvider: ChatSourceName | null;
  target: string;
  resolvedVideoId: string | null;
  message: string;
  reconnectAttempts: number;
  quotaUnitsUsed: number;
}

export interface QueuedSpeechItem {
  id: string;
  event: ChatEvent;
  spokenText: string;
  priority: ChatPriority;
  enqueuedAt: number;
}

export interface ActiveSpeechPayload {
  item: QueuedSpeechItem;
  audioUrl: string;
  provider: 'edge' | 'sapi';
  mimeType: string;
}

export interface AppStats {
  received: number;
  spoken: number;
  filtered: number;
  deduplicated: number;
  cacheHits: number;
  ttsFallbacks: number;
}

export interface RuntimeSnapshot {
  config: PublicAppConfig;
  hasObsPassword: boolean;
  playerCount: number;
  sourceStatus: SourceStatus;
  queue: QueuedSpeechItem[];
  isPaused: boolean;
  currentSpeech: ActiveSpeechPayload | null;
  obsConnected: boolean;
  obsStreamAudio: boolean;
  recentMessages: Array<{
    event: ChatEvent;
    status: 'queued' | 'spoken' | 'filtered' | 'deduplicated' | 'dropped' | 'error';
    reason?: string;
  }>;
  stats: AppStats;
}

export type WsServerMessage =
  | { type: 'snapshot'; payload: RuntimeSnapshot }
  | { type: 'chat_message'; payload: RuntimeSnapshot['recentMessages'][number] }
  | { type: 'source_status'; payload: SourceStatus }
  | { type: 'queue_update'; payload: { queue: QueuedSpeechItem[]; isPaused: boolean } }
  | { type: 'play_audio'; payload: ActiveSpeechPayload }
  | { type: 'stop_audio'; payload: { itemId?: string } }
  | { type: 'obs_status'; payload: { connected: boolean; streamAudio: boolean } }
  | { type: 'stats_update'; payload: AppStats }
  | { type: 'player_status'; payload: { playerCount: number } }
  | { type: 'toast'; payload: { level: 'info' | 'warn' | 'error'; message: string } };

export const WsClientMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('pause') }),
  z.object({ type: z.literal('resume') }),
  z.object({ type: z.literal('toggle_pause') }),
  z.object({ type: z.literal('skip'), itemId: z.string().optional() }),
  z.object({ type: z.literal('clear_queue') }),
  z.object({ type: z.literal('reconnect_source') }),
  z.object({ type: z.literal('toggle_stream_audio') }),
  z.object({ type: z.literal('set_stream_audio'), enabled: z.boolean() }),
  z.object({ type: z.literal('playback_ended'), itemId: z.string() }),
  z.object({
    type: z.literal('playback_error'),
    itemId: z.string(),
    reason: z.string().max(300).optional(),
  }),
  z.object({
    type: z.literal('mute_user'),
    authorName: z.string().trim().min(1).max(120),
    authorId: z.string().max(120).optional(),
  }),
]);
export type WsClientMessage = z.infer<typeof WsClientMessageSchema>;

export function cleanEnvString(val: string | undefined): string | undefined {
  if (val === undefined || val === null) {
    return undefined;
  }
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function parsePort(raw: unknown, label = 'port', fallback?: number): number {
  if (raw === undefined || raw === null) {
    if (fallback !== undefined) {
      return fallback;
    }
    throw new Error(`${label} requires a valid port number (1-65535)`);
  }

  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 1 || raw > 65535) {
      throw new Error(`${label} must be an integer between 1 and 65535, received: ${raw}`);
    }
    return raw;
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '') {
      if (fallback !== undefined) {
        return fallback;
      }
      throw new Error(`${label} requires a valid port number (1-65535)`);
    }

    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`${label} must be an integer between 1 and 65535, received: ${raw}`);
    }

    const n = Number(trimmed);
    if (n < 1 || n > 65535) {
      throw new Error(`${label} must be between 1 and 65535, received: ${raw}`);
    }
    return n;
  }

  throw new Error(`${label} requires a valid port number (1-65535)`);
}

export interface CliArgs {
  mockChat: boolean;
  port: number;
  host: string;
  target: string | undefined;
}

export function parseCliArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliArgs {
  let mockChat = false;
  let port = parsePort(env.PORT, 'PORT', 3200);
  let host = cleanEnvString(env.HOST) ?? '127.0.0.1';
  let target = cleanEnvString(env.YOUTUBE_TARGET) ?? undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === '--mock-chat') {
      mockChat = true;
    } else if (arg === '--port') {
      const nextVal = argv[i + 1];
      if (nextVal === undefined || nextVal.startsWith('--')) {
        throw new Error('Flag --port requires a value (1-65535)');
      }
      port = parsePort(nextVal, '--port');
      i += 1;
    } else if (arg.startsWith('--port=')) {
      const val = arg.slice('--port='.length);
      port = parsePort(val, '--port');
    } else if (arg === '--host') {
      const nextVal = argv[i + 1];
      if (nextVal === undefined || nextVal.startsWith('--')) {
        throw new Error('Flag --host requires a value');
      }
      const trimmedHost = nextVal.trim();
      if (!trimmedHost) {
        throw new Error('Flag --host requires a non-empty value');
      }
      host = trimmedHost;
      i += 1;
    } else if (arg.startsWith('--host=')) {
      const trimmedHost = arg.slice('--host='.length).trim();
      if (!trimmedHost) {
        throw new Error('Flag --host requires a non-empty value');
      }
      host = trimmedHost;
    } else if (arg === '--target') {
      const nextVal = argv[i + 1];
      if (nextVal === undefined || nextVal.startsWith('--')) {
        throw new Error('Flag --target requires a value');
      }
      const trimmedTarget = nextVal.trim();
      if (!trimmedTarget) {
        throw new Error('Flag --target requires a non-empty value');
      }
      target = trimmedTarget;
      i += 1;
    } else if (arg.startsWith('--target=')) {
      const trimmedTarget = arg.slice('--target='.length).trim();
      if (!trimmedTarget) {
        throw new Error('Flag --target requires a non-empty value');
      }
      target = trimmedTarget;
    }
  }

  return { mockChat, port, host, target };
}

function parseTtsVolume(raw: unknown): number {
  if (raw === undefined || raw === null) {
    return 1;
  }
  const str = String(raw).trim();
  if (str === '') {
    return 1;
  }
  const num = Number(str);
  if (!Number.isFinite(num) || num < 0 || num > 1) {
    console.warn(
      `Invalid TTS_VOLUME "${str}". Expected a number between 0 and 1. Falling back to 1.`,
    );
    return 1;
  }
  return num;
}

function parseTtsRate(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  const str = String(raw).trim();
  if (str === '') {
    return undefined;
  }
  if (!/^[+-]\d+%$/.test(str)) {
    console.warn(
      `Invalid TTS_RATE "${str}". Expected format "[+-]\\d+%". Falling back to default.`,
    );
    return undefined;
  }
  return str;
}

function parseObsUrl(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  const str = String(raw).trim();
  if (str === '') {
    return undefined;
  }
  if (!/^wss?:\/\/\S+$/i.test(str)) {
    console.warn(
      `Invalid OBS_WS_URL "${str}". Expected ws:// or wss:// URL. Falling back to default.`,
    );
    return undefined;
  }
  return str;
}
function parseTtsPitch(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  const str = String(raw).trim();
  if (str === '') {
    return undefined;
  }
  if (!/^[+-]\d+Hz$/.test(str)) {
    console.warn(
      `Invalid TTS_PITCH "${str}". Expected format "[+-]\\d+Hz". Falling back to default.`,
    );
    return undefined;
  }
  return str;
}

export type DeepPartial<T> = {
  [P in keyof T]?: T[P] extends object ? DeepPartial<T[P]> : T[P];
};

export interface ResolvedEnvDefaults {
  host: string;
  dataDir: string;
  target?: string;
  tts: Partial<TtsSettings>;
  obs: Partial<ObsSettings>;
  config: DeepPartial<AppConfig>;
}

export function resolveEnvDefaults(env: NodeJS.ProcessEnv = process.env): ResolvedEnvDefaults {
  const host = cleanEnvString(env.HOST) ?? '127.0.0.1';
  const dataDir = cleanEnvString(env.DATA_DIR) ?? './data';
  const target = cleanEnvString(env.YOUTUBE_TARGET);
  const voice = cleanEnvString(env.TTS_VOICE);
  const rate = parseTtsRate(env.TTS_RATE);
  const pitch = parseTtsPitch(env.TTS_PITCH);
  const volume = parseTtsVolume(env.TTS_VOLUME);

  const obsUrl = parseObsUrl(env.OBS_WS_URL);
  const obsPassword = cleanEnvString(env.OBS_WS_PASSWORD) ?? '';
  const obsPlayerInput = cleanEnvString(env.OBS_PLAYER_INPUT_NAME);
  const obsSignalInput = cleanEnvString(env.OBS_SIGNAL_INPUT_NAME);

  const tts: Partial<TtsSettings> = {
    enabled: true,
    engineMode: 'auto',
    ...(voice !== undefined ? { voice } : {}),
    ...(rate !== undefined ? { rate } : {}),
    ...(pitch !== undefined ? { pitch } : {}),
    volume,
    speakAuthor: true,
    superchatTemplate: '{author} donó {amount}: {text}',
    memberTemplate: 'Nuevo miembro {author}: {text}',
    giftMembershipTemplate: '{author}: {text}',
    maxQueueSize: 40,
  };

  const obs: Partial<ObsSettings> = {
    enabled: true,
    ...(obsUrl !== undefined ? { url: obsUrl } : {}),
    password: obsPassword,
    ...(obsPlayerInput !== undefined ? { playerInputName: obsPlayerInput } : {}),
    ...(obsSignalInput !== undefined ? { signalInputName: obsSignalInput } : {}),
    streamAudioEnabled: false,
  };

  const config: DeepPartial<AppConfig> = {
    target: target ?? '',
    tts,
    obs,
  };

  return {
    host,
    dataDir,
    target,
    tts,
    obs,
    config,
  };
}
