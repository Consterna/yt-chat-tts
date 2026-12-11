import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as grpcType from '@grpc/grpc-js';
import type * as protoLoaderType from '@grpc/proto-loader';
import type { ChatEvent, ChatMessageKind } from '../shared/schemas.js';
import {
  computePriority,
  extractYouTubeTarget,
  FatalSourceError,
  NoActiveLiveChatError,
  type ChatModerationEvent,
  type ChatSource,
  type SourceCallbacks,
} from './types.js';

let grpcModulePromise: Promise<typeof grpcType> | null = null;
let protoLoaderModulePromise: Promise<typeof protoLoaderType> | null = null;

export function loadGrpc(): Promise<typeof grpcType> {
  if (!grpcModulePromise) {
    grpcModulePromise = import('@grpc/grpc-js').catch((err) => {
      grpcModulePromise = null;
      throw err;
    });
  }
  return grpcModulePromise;
}

export function loadProtoLoader(): Promise<typeof protoLoaderType> {
  if (!protoLoaderModulePromise) {
    protoLoaderModulePromise = import('@grpc/proto-loader').catch((err) => {
      protoLoaderModulePromise = null;
      throw err;
    });
  }
  return protoLoaderModulePromise;
}

export function resetGrpcModulesCache(): void {
  grpcModulePromise = null;
  protoLoaderModulePromise = null;
}

export interface GrpcProtoAuthorDetails {
  channel_id?: string;
  display_name?: string;
  is_verified?: boolean;
  is_chat_owner?: boolean;
  is_chat_sponsor?: boolean;
  is_chat_moderator?: boolean;
}

export interface GrpcProtoSnippet {
  type?: string | number;
  author_channel_id?: string;
  published_at?: string;
  display_message?: string;
  text_message_details?: { message_text?: string };
  super_chat_details?: {
    amount_micros?: string | number;
    currency?: string;
    amount_display_string?: string;
    user_comment?: string;
  };
  super_sticker_details?: {
    amount_micros?: string | number;
    currency?: string;
    amount_display_string?: string;
    super_sticker_metadata?: { alt_text?: string };
  };
  new_sponsor_details?: { member_level_name?: string };
  member_milestone_chat_details?: { member_month?: number; user_comment?: string };
  membership_gifting_details?: { gift_memberships_count?: number };
  user_banned_details?: {
    banned_user_details?: { channel_id?: string; display_name?: string };
    ban_type?: string | number;
    ban_duration_seconds?: string | number;
  };
  message_deleted_details?: { deleted_message_id?: string };
}

export interface GrpcProtoMessage {
  id?: string;
  snippet?: GrpcProtoSnippet;
  author_details?: GrpcProtoAuthorDetails;
}

export interface GrpcStreamListResponse {
  offline_at?: string;
  next_page_token?: string;
  items?: GrpcProtoMessage[];
}

export interface GrpcStreamListRequest {
  live_chat_id: string;
  part: string[];
  max_results?: number;
  page_token?: string;
  hl?: string;
}

export interface GrpcReadableStream {
  on(event: 'data', listener: (response: GrpcStreamListResponse) => void): this;
  on(event: 'metadata', listener: (metadata: unknown) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'end', listener: () => void): this;
  cancel(): void;
  removeAllListeners(): void;
}

export interface GrpcChatClient {
  StreamList(request: GrpcStreamListRequest, metadata: unknown): GrpcReadableStream;
  close(): void;
}

export interface GrpcSourceOptions {
  apiKey: string;
  endpoint?: string;
  protoPath?: string;
  hl?: string;
  backlogGraceMs?: number;
  fetchTimeoutMs?: number;
  eofContinueDelayMs?: number;
  maxConsecutiveEmptyEofs?: number;
  fetchFn?: typeof fetch;
  clientFactory?: (endpoint: string) => Promise<GrpcChatClient>;
}

export type GrpcServiceCtor = new (
  address: string,
  creds: grpcType.ChannelCredentials,
) => GrpcChatClient;

const protoServiceCache = new Map<string, Promise<GrpcServiceCtor>>();

export function getProtoServiceCtor(protoPath: string): Promise<GrpcServiceCtor> {
  const resolvedPath = path.resolve(protoPath);
  let cached = protoServiceCache.get(resolvedPath);
  if (!cached) {
    cached = (async () => {
      const [grpc, protoLoader] = await Promise.all([loadGrpc(), loadProtoLoader()]);
      const packageDef = await protoLoader.load(resolvedPath, {
        keepCase: true,
        longs: String,
        enums: String,
        defaults: true,
        oneofs: true,
      });
      const loaded = grpc.loadPackageDefinition(packageDef) as unknown as {
        youtube?: {
          api?: {
            v3?: {
              V3DataLiveChatMessageService?: GrpcServiceCtor;
            };
          };
        };
      };

      const ServiceCtor = loaded.youtube?.api?.v3?.V3DataLiveChatMessageService;
      if (!ServiceCtor) {
        throw new Error('Failed to load youtube.api.v3.V3DataLiveChatMessageService from proto');
      }
      return ServiceCtor;
    })().catch((err) => {
      protoServiceCache.delete(resolvedPath);
      throw err;
    });
    protoServiceCache.set(resolvedPath, cached);
  }
  return cached;
}

export function resetProtoServiceCache(): void {
  protoServiceCache.clear();
}

const DEFAULT_ENDPOINT = 'youtube.googleapis.com:443';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROTO_PATH = path.resolve(__dirname, '../../proto/stream_list.proto');

async function createDefaultClient(endpoint: string, protoPath: string): Promise<GrpcChatClient> {
  const [grpc, ServiceCtor] = await Promise.all([loadGrpc(), getProtoServiceCtor(protoPath)]);
  return new ServiceCtor(endpoint, grpc.credentials.createSsl());
}

export class GrpcOfficialSource implements ChatSource {
  readonly name = 'grpc' as const;
  private readonly apiKey: string;
  private readonly endpoint: string;
  private readonly protoPath: string;
  private readonly hl: string;
  private readonly backlogGraceMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly eofContinueDelayMs: number;
  private readonly maxConsecutiveEmptyEofs: number;
  private readonly fetchFn: typeof fetch;
  private readonly clientFactory?: (endpoint: string) => Promise<GrpcChatClient>;

  private client: GrpcChatClient | null = null;
  private stream: GrpcReadableStream | null = null;
  private fetchAbortController: AbortController | null = null;
  private continueTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private generation = 0;
  private lastLiveChatId: string | null = null;
  private nextPageToken: string | undefined;
  private quotaUnitsUsed = 0;

  constructor(options: GrpcSourceOptions) {
    this.apiKey = options.apiKey.trim();
    this.endpoint = options.endpoint ?? DEFAULT_ENDPOINT;
    this.protoPath = options.protoPath ?? DEFAULT_PROTO_PATH;
    this.hl = options.hl ?? 'es';
    this.backlogGraceMs = options.backlogGraceMs ?? 10_000;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? 10_000;
    this.eofContinueDelayMs = options.eofContinueDelayMs ?? 250;
    this.maxConsecutiveEmptyEofs = options.maxConsecutiveEmptyEofs ?? 3;
    this.fetchFn = options.fetchFn ?? fetch;
    this.clientFactory = options.clientFactory;
  }

  getNextPageToken(): string | undefined {
    return this.nextPageToken;
  }

  getQuotaUnitsUsed(): number {
    return this.quotaUnitsUsed;
  }

  async start(target: string, callbacks: SourceCallbacks): Promise<void> {
    const currentGen = ++this.generation;
    await this.stopInternal();
    if (this.generation !== currentGen) {
      return;
    }
    this.stopped = false;
    const connectionStartedAtMs = Date.now();

    if (!this.apiKey) {
      throw new FatalSourceError('YOUTUBE_API_KEY es requerida para el respaldo gRPC oficial');
    }

    const parsed = extractYouTubeTarget(target);
    if (!parsed) {
      throw new FatalSourceError(`Objetivo YouTube inválido para gRPC: "${target}"`);
    }

    let resolvedVideoId: string | null = null;
    let liveChatId: string;

    if (parsed.kind === 'liveChatId') {
      liveChatId = parsed.liveChatId;
    } else if (parsed.kind === 'videoId') {
      resolvedVideoId = parsed.videoId;
      callbacks.onStatus({
        state: 'connecting',
        activeProvider: 'grpc',
        target,
        resolvedVideoId,
        message: 'Resolviendo activeLiveChatId vía Data API v3...',
        reconnectAttempts: 0,
        quotaUnitsUsed: this.quotaUnitsUsed,
      });
      const fetchAbort = new AbortController();
      this.fetchAbortController = fetchAbort;
      try {
        liveChatId = await this.fetchLiveChatIdByVideoId(parsed.videoId, fetchAbort.signal);
      } catch (err) {
        if (this.stopped || this.generation !== currentGen) {
          return;
        }
        throw err;
      } finally {
        if (this.fetchAbortController === fetchAbort) {
          this.fetchAbortController = null;
        }
      }
    } else {
      throw new FatalSourceError(
        `gRPC oficial requiere Video ID o URL con v=... (no soporta ${parsed.kind} directo sin resolver)`,
      );
    }

    if (this.stopped || this.generation !== currentGen) {
      return;
    }

    let client: GrpcChatClient;
    let grpc: typeof grpcType;
    try {
      client = this.clientFactory
        ? await this.clientFactory(this.endpoint)
        : await createDefaultClient(this.endpoint, this.protoPath);
      if (this.stopped || this.generation !== currentGen) {
        client.close();
        return;
      }
      this.client = client;

      grpc = await loadGrpc();
      if (this.stopped || this.generation !== currentGen) {
        return;
      }
    } catch (err) {
      if (this.stopped || this.generation !== currentGen) {
        return;
      }
      throw err;
    }

    if (this.lastLiveChatId !== liveChatId) {
      this.lastLiveChatId = liveChatId;
      this.nextPageToken = undefined;
    }

    const metadata = new grpc.Metadata();
    metadata.add('x-goog-api-key', this.apiKey);

    let endedOffline = false;
    let consecutiveEmptyEofs = 0;
    let hasProcessedInitialPage = false;

    const openStream = (isContinuation: boolean) => {
      if (
        this.stopped ||
        this.generation !== currentGen ||
        endedOffline ||
        this.client !== client
      ) {
        return;
      }

      const hadInitialPageToken = Boolean(this.nextPageToken);
      const request: GrpcStreamListRequest = {
        live_chat_id: liveChatId,
        part: ['id', 'snippet', 'authorDetails'],
        max_results: 200,
        hl: this.hl,
        ...(this.nextPageToken ? { page_token: this.nextPageToken } : {}),
      };

      this.quotaUnitsUsed += 5;
      const stream = client.StreamList(request, metadata);
      this.stream = stream;

      let streamConnectedEmitted = false;
      let streamReceivedData = false;
      let streamHadError = false;

      if (!isContinuation) {
        callbacks.onStatus({
          state: 'connecting',
          activeProvider: 'grpc',
          target,
          resolvedVideoId,
          message: 'Abriendo stream gRPC oficial...',
          reconnectAttempts: 0,
          quotaUnitsUsed: this.quotaUnitsUsed,
        });
      } else {
        streamConnectedEmitted = true;
        callbacks.onStatus({
          state: 'connected',
          activeProvider: 'grpc',
          target,
          resolvedVideoId,
          message: `Conectado vía gRPC oficial (${this.quotaUnitsUsed} unidades de cuota usadas)`,
          reconnectAttempts: 0,
          quotaUnitsUsed: this.quotaUnitsUsed,
        });
      }

      const markStreamConnected = () => {
        if (
          streamConnectedEmitted ||
          this.stopped ||
          this.generation !== currentGen ||
          endedOffline
        ) {
          return;
        }
        streamConnectedEmitted = true;
        callbacks.onStatus({
          state: 'connected',
          activeProvider: 'grpc',
          target,
          resolvedVideoId,
          message: `Conectado vía gRPC oficial (${this.quotaUnitsUsed} unidades de cuota usadas)`,
          reconnectAttempts: 0,
          quotaUnitsUsed: this.quotaUnitsUsed,
        });
      };

      stream.on('metadata', () => {
        if (this.stopped || this.generation !== currentGen || this.stream !== stream) {
          return;
        }
        markStreamConnected();
      });

      stream.on('data', (response: GrpcStreamListResponse) => {
        if (
          this.stopped ||
          this.generation !== currentGen ||
          endedOffline ||
          this.stream !== stream
        ) {
          return;
        }

        streamReceivedData = true;
        consecutiveEmptyEofs = 0;
        markStreamConnected();

        if (response.next_page_token) {
          this.nextPageToken = response.next_page_token;
        }

        const shouldFilterBacklog = !hasProcessedInitialPage && !hadInitialPageToken;
        hasProcessedInitialPage = true;
        const cutoffMs = connectionStartedAtMs - this.backlogGraceMs;

        if (Array.isArray(response.items)) {
          for (const item of response.items) {
            const rawType = String(item.snippet?.type ?? '');
            if (rawType === 'CHAT_ENDED_EVENT' || rawType === '4') {
              endedOffline = true;
              callbacks.onStatus({
                state: 'disconnected',
                activeProvider: 'grpc',
                target,
                resolvedVideoId,
                message: 'Chat en vivo finalizado por la transmisión (CHAT_ENDED_EVENT)',
                reconnectAttempts: 0,
                quotaUnitsUsed: this.quotaUnitsUsed,
              });
              void this.stopInternal().catch(() => undefined);
              return;
            }

            const moderation = this.mapProtoModeration(item);
            if (moderation) {
              callbacks.onModeration?.(moderation);
              continue;
            }

            if (shouldFilterBacklog && item.snippet?.published_at) {
              const publishedMs = Date.parse(item.snippet.published_at);
              if (Number.isFinite(publishedMs) && publishedMs < cutoffMs) {
                continue;
              }
            }

            const event = this.mapProtoMessage(item);
            if (event) {
              callbacks.onEvent(event);
            }
          }
        }

        if (response.offline_at) {
          endedOffline = true;
          callbacks.onStatus({
            state: 'disconnected',
            activeProvider: 'grpc',
            target,
            resolvedVideoId,
            message: `Transmisión finalizada (${response.offline_at})`,
            reconnectAttempts: 0,
            quotaUnitsUsed: this.quotaUnitsUsed,
          });
          void this.stopInternal().catch(() => undefined);
        }
      });

      stream.on('error', (err: Error) => {
        if (
          this.stopped ||
          this.generation !== currentGen ||
          endedOffline ||
          this.stream !== stream
        ) {
          return;
        }
        streamHadError = true;

        const grpcFatalCodes = new Set<unknown>([3, 5, 7, 8, 16, '3', '5', '7', '8', '16']);
        const errCode = (err as { code?: unknown })?.code;
        const isGrpcFatal = errCode !== undefined && grpcFatalCodes.has(errCode);
        if (isGrpcFatal) {
          const fatal = new FatalSourceError(
            `Error fatal gRPC (${String(errCode)}): ${err.message}`,
            { cause: err },
          );
          callbacks.onError?.(fatal);
          return;
        }

        callbacks.onError?.(err);
      });

      stream.on('end', () => {
        if (
          this.stopped ||
          this.generation !== currentGen ||
          endedOffline ||
          streamHadError ||
          this.stream !== stream
        ) {
          return;
        }

        // Normal StreamList server EOF: detach ended stream and reopen with nextPageToken
        this.stream = null;
        try {
          stream.removeAllListeners();
          stream.on('error', () => undefined);
        } catch {
          // Ignore listener cleanup errors
        }

        if (!streamReceivedData) {
          consecutiveEmptyEofs += 1;
          if (consecutiveEmptyEofs >= this.maxConsecutiveEmptyEofs) {
            callbacks.onError?.(
              new Error('El stream gRPC oficial cerró repetidamente sin datos ni continuación'),
            );
            return;
          }
        }

        const delayMs = streamReceivedData
          ? this.eofContinueDelayMs
          : Math.max(this.eofContinueDelayMs, 500) * consecutiveEmptyEofs;

        this.clearContinueTimer();
        const timer = setTimeout(() => {
          this.continueTimer = null;
          if (this.stopped || this.generation !== currentGen || endedOffline) {
            return;
          }
          try {
            openStream(true);
          } catch (err) {
            callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
          }
        }, delayMs);
        timer.unref?.();
        this.continueTimer = timer;
      });
    };

    openStream(false);
  }

  async stop(): Promise<void> {
    this.generation += 1;
    await this.stopInternal();
  }

  private clearContinueTimer(): void {
    if (this.continueTimer !== null) {
      clearTimeout(this.continueTimer);
      this.continueTimer = null;
    }
  }

  private async stopInternal(): Promise<void> {
    this.stopped = true;
    this.clearContinueTimer();
    if (this.fetchAbortController) {
      this.fetchAbortController.abort();
      this.fetchAbortController = null;
    }
    if (this.stream) {
      const staleStream = this.stream;
      this.stream = null;
      try {
        staleStream.removeAllListeners();
        // Keep a no-op error listener so async CANCELLED errors emitted by @grpc/grpc-js on cancel() never crash Node.js.
        staleStream.on('error', () => undefined);
        staleStream.cancel();
      } catch {
        // Ignore teardown failures
      }
    }
    if (this.client) {
      try {
        this.client.close();
      } catch {
        // Ignore client close errors
      }
      this.client = null;
    }
  }

  private async fetchLiveChatIdByVideoId(
    videoId: string,
    externalSignal?: AbortSignal,
  ): Promise<string> {
    this.quotaUnitsUsed += 1;
    const url = new URL('https://www.googleapis.com/youtube/v3/videos');
    url.searchParams.set('part', 'liveStreamingDetails');
    url.searchParams.set('id', videoId);
    url.searchParams.set('key', this.apiKey);

    const reqAbort = new AbortController();
    const onExternalAbort = () => reqAbort.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        reqAbort.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const timer =
      this.fetchTimeoutMs > 0 && Number.isFinite(this.fetchTimeoutMs)
        ? setTimeout(() => reqAbort.abort(), this.fetchTimeoutMs)
        : undefined;

    const raceWithAbort = <T>(promise: Promise<T>): Promise<T> => {
      promise.catch(() => undefined);
      return new Promise<T>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (settled) {
            return;
          }
          settled = true;
          reject(new Error('Búsqueda de activeLiveChatId abortada o fuera de tiempo'));
        };
        if (reqAbort.signal.aborted) {
          onAbort();
          return;
        }
        reqAbort.signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
          (value) => {
            if (settled) {
              return;
            }
            settled = true;
            reqAbort.signal.removeEventListener('abort', onAbort);
            resolve(value);
          },
          (err) => {
            if (settled) {
              return;
            }
            settled = true;
            reqAbort.signal.removeEventListener('abort', onAbort);
            reject(err);
          },
        );
      });
    };

    let body: {
      items?: Array<{ liveStreamingDetails?: { activeLiveChatId?: string } }>;
    };
    try {
      const res = await raceWithAbort(this.fetchFn(url, { signal: reqAbort.signal }));
      if (!res.ok) {
        const msg = `Error YouTube videos.list (${res.status}) al buscar activeLiveChatId`;
        if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404) {
          throw new FatalSourceError(msg);
        }
        throw new Error(msg);
      }
      body = (await raceWithAbort(res.json())) as {
        items?: Array<{ liveStreamingDetails?: { activeLiveChatId?: string } }>;
      };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }

    const activeLiveChatId = body.items?.[0]?.liveStreamingDetails?.activeLiveChatId;
    if (!activeLiveChatId) {
      throw new NoActiveLiveChatError(`El video ${videoId} no tiene un activeLiveChatId activo`);
    }
    return activeLiveChatId;
  }

  private mapProtoModeration(msg: GrpcProtoMessage): ChatModerationEvent | null {
    const snippet = msg.snippet;
    if (!snippet) {
      return null;
    }
    const rawType = String(snippet.type ?? '');

    if (
      rawType === 'TOMBSTONE' ||
      rawType === '2' ||
      rawType === 'MESSAGE_DELETED_EVENT' ||
      rawType === '8'
    ) {
      const deletedId =
        snippet.message_deleted_details?.deleted_message_id?.trim() || msg.id?.trim();
      return deletedId ? { kind: 'delete_message', messageId: deletedId } : null;
    }

    if (rawType === 'USER_BANNED_EVENT' || rawType === '10') {
      const banned = snippet.user_banned_details?.banned_user_details;
      const authorId = banned?.channel_id?.trim() || '';
      const authorName = banned?.display_name?.trim() || undefined;
      if (authorId || authorName) {
        return { kind: 'delete_author', authorId, authorName };
      }
    }

    return null;
  }

  private mapProtoMessage(msg: GrpcProtoMessage): ChatEvent | null {
    const id = msg.id?.trim();
    const snippet = msg.snippet;
    if (!id || !snippet) {
      return null;
    }

    const rawType = String(snippet.type ?? '');
    const author = msg.author_details;
    const isOwner = Boolean(author?.is_chat_owner);
    const isModerator = Boolean(author?.is_chat_moderator);
    const isMember = Boolean(author?.is_chat_sponsor);
    const isVerified = Boolean(author?.is_verified);

    let kind: ChatMessageKind | null = null;
    let isSuperChat = false;
    const displayMsg = snippet.display_message?.trim() ?? '';
    let text = displayMsg;
    let amountDisplay: string | undefined;
    let amountMicros: number | undefined;
    let currency: string | undefined;
    let memberMonths: number | undefined;
    let isMilestone = false;

    const parseAmountMicros = (raw: string | number | undefined): number | undefined => {
      if (raw === undefined || raw === null || raw === '') {
        return undefined;
      }
      const num = Number(raw);
      return Number.isFinite(num) && num > 0 ? num : undefined;
    };

    if (rawType === 'TEXT_MESSAGE_EVENT' || rawType === '1') {
      kind = 'text';
      text = snippet.text_message_details?.message_text?.trim() || displayMsg;
      if (!text) {
        return null;
      }
    } else if (rawType === 'SUPER_CHAT_EVENT' || rawType === '15') {
      kind = 'superchat';
      isSuperChat = true;
      text = snippet.super_chat_details
        ? snippet.super_chat_details.user_comment?.trim() || 'Super Chat'
        : displayMsg || 'Super Chat';
      amountDisplay = snippet.super_chat_details?.amount_display_string?.trim() || undefined;
      amountMicros = parseAmountMicros(snippet.super_chat_details?.amount_micros);
      currency = snippet.super_chat_details?.currency?.trim() || undefined;
    } else if (rawType === 'SUPER_STICKER_EVENT' || rawType === '16') {
      kind = 'supersticker';
      isSuperChat = true;
      text = snippet.super_sticker_details
        ? snippet.super_sticker_details.super_sticker_metadata?.alt_text?.trim() || 'Super Sticker'
        : displayMsg || 'Super Sticker';
      amountDisplay = snippet.super_sticker_details?.amount_display_string?.trim() || undefined;
      amountMicros = parseAmountMicros(snippet.super_sticker_details?.amount_micros);
      currency = snippet.super_sticker_details?.currency?.trim() || undefined;
    } else if (rawType === 'NEW_SPONSOR_EVENT' || rawType === '7') {
      kind = 'membership';
      const levelName = snippet.new_sponsor_details?.member_level_name?.trim() || 'Canal';
      text = displayMsg || `Nuevo miembro (${levelName})`;
    } else if (rawType === 'MEMBER_MILESTONE_CHAT_EVENT' || rawType === '17') {
      kind = 'membership';
      isMilestone = true;
      const rawMonths = snippet.member_milestone_chat_details?.member_month;
      if (typeof rawMonths === 'number' && Number.isFinite(rawMonths) && rawMonths > 0) {
        memberMonths = Math.floor(rawMonths);
      }
      const comment = snippet.member_milestone_chat_details?.user_comment?.trim() || '';
      const monthFallback = memberMonths
        ? `${memberMonths} ${memberMonths === 1 ? 'mes' : 'meses'} como miembro`
        : 'Aniversario de miembro';
      text = snippet.member_milestone_chat_details
        ? comment || monthFallback
        : displayMsg || monthFallback;
    } else if (rawType === 'MEMBERSHIP_GIFTING_EVENT' || rawType === '18') {
      kind = 'gift_membership';
      const rawCount = snippet.membership_gifting_details?.gift_memberships_count;
      const count = typeof rawCount === 'number' && rawCount > 0 ? rawCount : 1;
      text = displayMsg || `Regaló ${count} membresías`;
    }

    if (!kind) {
      return null;
    }

    return {
      id,
      source: 'grpc',
      kind,
      priority: computePriority({
        isSuperChat,
        isMember: isMember || kind === 'membership' || kind === 'gift_membership',
      }),
      authorId: author?.channel_id || snippet.author_channel_id || '',
      authorName: author?.display_name?.trim() || 'Usuario',
      isOwner,
      isModerator,
      isMember: isMember || kind === 'membership' || kind === 'gift_membership',
      isVerified,
      text,
      amountDisplay,
      amountMicros: Number.isFinite(amountMicros) ? amountMicros : undefined,
      currency,
      ...(memberMonths !== undefined ? { memberMonths } : {}),
      ...(isMilestone ? { isMilestone: true } : {}),
      publishedAt: snippet.published_at || new Date().toISOString(),
    };
  }
}
