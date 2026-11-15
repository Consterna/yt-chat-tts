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
  publishedAt: z.string(),
});
export type ChatEvent = z.infer<typeof ChatEventSchema>;

export const TtsSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  engineMode: z.enum(['auto', 'edge', 'sapi']).default('auto'),
  voice: z.string().min(1).default('es-CO-GonzaloNeural'),
  rate: z
    .string()
    .regex(/^[+-]\d+%$/)
    .default('+0%'),
  pitch: z
    .string()
    .regex(/^[+-]\d+Hz$/)
    .default('+0Hz'),
  volume: z.number().min(0).max(1).default(1),
  speakAuthor: z.boolean().default(true),
  superchatTemplate: z.string().min(1).max(200).default('{author} donó {amount}: {text}'),
  memberTemplate: z.string().min(1).max(200).default('Nuevo miembro {author}: {text}'),
  maxQueueSize: z.number().int().min(1).max(200).default(40),
});
export type TtsSettings = z.infer<typeof TtsSettingsSchema>;

export const FilterSettingsSchema = z.object({
  maxLength: z.number().int().min(20).max(500).default(180),
  stripUrls: z.boolean().default(true),
  maxEmojiCount: z.number().int().min(0).max(50).default(6),
  maxCapsRatio: z.number().min(0.1).max(1).default(0.75),
  minCapsLength: z.number().int().min(4).max(100).default(8),
  blockedUsers: z.array(z.string().min(1)).default(['Nightbot', 'StreamElements', 'Streamlabs']),
  blockedWords: z.array(z.string().min(1)).default([]),
  cooldownMs: z.number().int().min(0).max(120_000).default(4_000),
  ignoreBotCommands: z.boolean().default(true),
  readMembersOnly: z.boolean().default(false),
});
export type FilterSettings = z.infer<typeof FilterSettingsSchema>;

export const ObsSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  url: z.string().min(1).default('ws://127.0.0.1:4455'),
  password: z.string().default(''),
  playerInputName: z.string().min(1).default('YT Chat TTS Player'),
  signalInputName: z.string().min(1).default('YT Chat TTS Signal'),
  streamAudioEnabled: z.boolean().default(false),
});
export type ObsSettings = z.infer<typeof ObsSettingsSchema>;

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
  tts: TtsSettingsSchema.partial().optional(),
  filters: FilterSettingsSchema.partial().optional(),
  obs: ObsSettingsSchema.partial().optional(),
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
  config: AppConfig;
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
  | { type: 'toast'; payload: { level: 'info' | 'warn' | 'error'; message: string } };

export const WsClientMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('pause') }),
  z.object({ type: z.literal('resume') }),
  z.object({ type: z.literal('toggle_pause') }),
  z.object({ type: z.literal('skip'), itemId: z.string().optional() }),
  z.object({ type: z.literal('clear_queue') }),
  z.object({ type: z.literal('toggle_stream_audio') }),
  z.object({ type: z.literal('set_stream_audio'), enabled: z.boolean() }),
  z.object({ type: z.literal('playback_ended'), itemId: z.string() }),
  z.object({
    type: z.literal('playback_error'),
    itemId: z.string(),
    reason: z.string().max(300).optional(),
  }),
]);
export type WsClientMessage = z.infer<typeof WsClientMessageSchema>;
