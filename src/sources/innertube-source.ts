import type { Helpers, Innertube, Misc, YT, YTNodes as YTNodesType } from 'youtubei.js';
import type { ChatEvent } from '../shared/schemas.js';
import {
  computePriority,
  extractYouTubeTarget,
  FatalSourceError,
  type ChatSource,
  type SourceCallbacks,
} from './types.js';

type YoutubeiModule = typeof import('youtubei.js');
let cachedYoutubeiPromise: Promise<YoutubeiModule> | null = null;

export function loadYoutubei(): Promise<YoutubeiModule> {
  if (!cachedYoutubeiPromise) {
    cachedYoutubeiPromise = import('youtubei.js').catch((err) => {
      cachedYoutubeiPromise = null;
      throw err;
    });
  }
  return cachedYoutubeiPromise;
}

export function resetYoutubeiCache(): void {
  cachedYoutubeiPromise = null;
}

function cleanNA(val: unknown, fallback = ''): string {
  if (typeof val !== 'string') {
    return fallback;
  }
  const trimmed = val.trim();
  if (!trimmed || trimmed === 'N/A') {
    return fallback;
  }
  return trimmed;
}

export function extractSafeText(textNode: unknown): string {
  if (!textNode) {
    return '';
  }
  if (typeof textNode === 'string') {
    return textNode.trim() === 'N/A' ? '' : textNode;
  }
  const obj = textNode as {
    runs?: Array<{
      text?: string;
      emoji?: {
        is_custom?: boolean;
        isCustomEmoji?: boolean;
      };
      is_custom?: boolean;
      isCustomEmoji?: boolean;
    }>;
    text?: string;
  };

  if (Array.isArray(obj.runs) && obj.runs.length > 0) {
    let result = '';
    for (const run of obj.runs) {
      const emoji = run.emoji;
      const isCustom = Boolean(
        emoji?.is_custom || emoji?.isCustomEmoji || run.is_custom || run.isCustomEmoji,
      );
      if (!isCustom) {
        result += run.text ?? '';
      }
    }
    return result;
  }

  if (typeof obj.text === 'string') {
    return obj.text.trim() === 'N/A' ? '' : obj.text;
  }

  return '';
}

function hasAuthorBadgeIcon(author: Misc.Author | undefined, iconType: string): boolean {
  if (!author || !Array.isArray(author.badges)) {
    return false;
  }
  for (const badge of author.badges) {
    if (badge && (badge as { icon_type?: string }).icon_type === iconType) {
      return true;
    }
  }
  return false;
}

function isOwnerAuthor(author: Misc.Author | undefined): boolean {
  return Boolean(author?.is_creator) || hasAuthorBadgeIcon(author, 'OWNER');
}

function isVerifiedAuthor(author: Misc.Author | undefined): boolean {
  return Boolean(author?.is_verified) || hasAuthorBadgeIcon(author, 'VERIFIED');
}

function isMemberAuthor(author: Misc.Author | undefined): boolean {
  if (!author) {
    return false;
  }
  if (author.is_public_subscriber) {
    return true;
  }
  if (!Array.isArray(author.badges)) {
    return false;
  }
  for (const badge of author.badges) {
    if (badge && (badge as { type?: string }).type === 'LiveChatAuthorBadge') {
      const candidate = badge as {
        custom_thumbnail?: unknown[];
        tooltip?: string;
        icon_type?: string;
      };
      if (Array.isArray(candidate.custom_thumbnail) && candidate.custom_thumbnail.length > 0) {
        return true;
      }
      const tooltip = (candidate.tooltip ?? '').toLowerCase();
      if (
        !candidate.icon_type &&
        (tooltip.includes('member') || tooltip.includes('miembro') || tooltip.includes('sponsor'))
      ) {
        return true;
      }
    }
  }
  return false;
}

function toIsoTimestamp(usec: string | number | undefined, fallbackMs: number): string {
  const numeric = typeof usec === 'string' ? Number(usec) : usec;
  if (typeof numeric === 'number' && Number.isFinite(numeric) && numeric > 0) {
    const ms = numeric > 1e14 ? Math.floor(numeric / 1000) : numeric;
    return new Date(ms).toISOString();
  }
  const safeFallback = Number.isFinite(fallbackMs) ? fallbackMs : Date.now();
  return new Date(safeFallback).toISOString();
}

export interface InnerTubeSourceOptions {
  backlogGraceMs?: number;
  connectTimeoutMs?: number;
  youtubeiLoader?: () => Promise<YoutubeiModule>;
  innertubeClient?: Innertube;
}

function awaitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<T> {
  promise.catch(() => undefined);

  if (signal.aborted) {
    return Promise.reject(new Error('Conexión InnerTube abortada'));
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new Error('Conexión InnerTube abortada'));
    };

    signal.addEventListener('abort', onAbort, { once: true });

    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(new Error(timeoutMessage));
      }, timeoutMs);
    }

    promise.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

export class InnerTubeSource implements ChatSource {
  readonly name = 'innertube' as const;
  private readonly backlogGraceMs: number;
  private readonly connectTimeoutMs: number;
  private readonly youtubeiLoader?: () => Promise<YoutubeiModule>;
  private readonly injectedClient?: Innertube;

  private innertube: Innertube | null = null;
  private liveChat: YT.LiveChat | null = null;
  private connectAbortController: AbortController | null = null;
  private stopped = false;
  private generation = 0;
  private connectionStartedAtMs = 0;
  private ytNodes: typeof YTNodesType | null = null;

  constructor(options: InnerTubeSourceOptions = {}) {
    this.backlogGraceMs = options.backlogGraceMs ?? 10_000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 20_000;
    this.youtubeiLoader = options.youtubeiLoader;
    this.injectedClient = options.innertubeClient;
  }

  async start(target: string, callbacks: SourceCallbacks): Promise<void> {
    const currentGen = ++this.generation;
    await this.stopInternal();
    if (this.generation !== currentGen) {
      return;
    }
    this.stopped = false;
    this.connectionStartedAtMs = Date.now();
    const connectAbort = new AbortController();
    this.connectAbortController = connectAbort;

    const parsed = extractYouTubeTarget(target);
    if (!parsed || parsed.kind === 'liveChatId') {
      throw new FatalSourceError(`Objetivo YouTube inválido para InnerTube: "${target}"`);
    }

    callbacks.onStatus({
      state: 'connecting',
      activeProvider: 'innertube',
      target,
      resolvedVideoId: parsed.kind === 'videoId' ? parsed.videoId : null,
      message: 'Conectando vía InnerTube (sin cuota API)...',
      reconnectAttempts: 0,
      quotaUnitsUsed: 0,
    });

    try {
      const ytModule = await awaitWithAbort(
        this.youtubeiLoader ? this.youtubeiLoader() : loadYoutubei(),
        connectAbort.signal,
        this.connectTimeoutMs,
        `Tiempo de espera agotado al cargar módulo InnerTube (${this.connectTimeoutMs}ms)`,
      );
      if (this.stopped || this.generation !== currentGen) {
        return;
      }

      this.ytNodes = ytModule.YTNodes;

      const yt =
        this.injectedClient ??
        (await awaitWithAbort(
          ytModule.Innertube.create({
            retrieve_player: false,
            enable_session_cache: false,
          }),
          connectAbort.signal,
          this.connectTimeoutMs,
          `Tiempo de espera agotado al inicializar InnerTube (${this.connectTimeoutMs}ms)`,
        ));
      if (this.stopped || this.generation !== currentGen) {
        return;
      }
      this.innertube = yt;

      let videoId: string;
      if (parsed.kind === 'videoId') {
        videoId = parsed.videoId;
      } else {
        const resolved = (await awaitWithAbort(
          yt.resolveURL(parsed.liveUrl),
          connectAbort.signal,
          this.connectTimeoutMs,
          `Tiempo de espera agotado al resolver canal en InnerTube (${this.connectTimeoutMs}ms)`,
        )) as {
          payload?: { videoId?: string };
          endpoint?: { payload?: { videoId?: string } };
        };
        if (this.stopped || this.generation !== currentGen) {
          return;
        }
        const maybeId = resolved?.payload?.videoId ?? resolved?.endpoint?.payload?.videoId;
        if (typeof maybeId !== 'string' || !maybeId) {
          const targetDesc = parsed.kind === 'handle' ? parsed.handle : parsed.channelId;
          throw new Error(`No se encontró transmisión en vivo para ${targetDesc}`);
        }
        videoId = maybeId;

        callbacks.onStatus({
          state: 'connecting',
          activeProvider: 'innertube',
          target,
          resolvedVideoId: videoId,
          message: 'Conectando al chat en vivo...',
          reconnectAttempts: 0,
          quotaUnitsUsed: 0,
        });
      }

      const info = await awaitWithAbort(
        yt.getInfo(videoId),
        connectAbort.signal,
        this.connectTimeoutMs,
        `Tiempo de espera agotado al obtener info del directo (${this.connectTimeoutMs}ms)`,
      );
      if (this.stopped || this.generation !== currentGen) {
        return;
      }

      const chat = info.getLiveChat?.();
      if (!chat) {
        throw new Error(`No se encontró chat en vivo para el video ${videoId}`);
      }
      this.liveChat = chat;

      chat.on('start', () => {
        if (this.stopped || this.generation !== currentGen) {
          return;
        }
        callbacks.onStatus({
          state: 'connected',
          activeProvider: 'innertube',
          target,
          resolvedVideoId: videoId,
          message: 'Conectado al chat en vivo (InnerTube)',
          reconnectAttempts: 0,
          quotaUnitsUsed: 0,
        });
      });

      chat.on('chat-update', (action: Helpers.YTNode) => {
        if (this.stopped || this.generation !== currentGen || !this.ytNodes) {
          return;
        }
        const event = this.mapActionToEvent(action, this.ytNodes);
        if (!event) {
          return;
        }

        const publishedMs = Date.parse(event.publishedAt);
        const cutoffMs = this.connectionStartedAtMs - this.backlogGraceMs;
        if (Number.isFinite(publishedMs) && publishedMs < cutoffMs) {
          return;
        }

        callbacks.onEvent(event);
      });

      chat.on('error', (err: unknown) => {
        if (this.stopped || this.generation !== currentGen) {
          return;
        }
        const normalized = err instanceof Error ? err : new Error(String(err));
        callbacks.onError?.(normalized);
      });

      chat.on('end', () => {
        if (this.stopped || this.generation !== currentGen) {
          return;
        }
        callbacks.onError?.(new Error('La conexión de InnerTube finalizó'));
      });

      chat.start();
    } catch (err) {
      if (this.stopped || this.generation !== currentGen) {
        return;
      }
      throw err;
    } finally {
      if (this.connectAbortController === connectAbort) {
        this.connectAbortController = null;
      }
    }
  }

  async stop(): Promise<void> {
    this.generation += 1;
    await this.stopInternal();
  }

  private async stopInternal(): Promise<void> {
    this.stopped = true;
    if (this.connectAbortController) {
      this.connectAbortController.abort();
      this.connectAbortController = null;
    }
    if (this.liveChat) {
      try {
        this.liveChat.removeAllListeners();
        this.liveChat.stop();
      } catch {
        // Ignore teardown failures
      }
      this.liveChat = null;
    }
    this.innertube = null;
  }

  private mapActionToEvent(action: Helpers.YTNode, ytNodes: typeof YTNodesType): ChatEvent | null {
    if (!action.is(ytNodes.AddChatItemAction)) {
      return null;
    }
    const item = action.item;
    if (!item) {
      return null;
    }
    const rawId = (item as { id?: unknown }).id;
    if (typeof rawId !== 'string' || !rawId.trim()) {
      return null;
    }

    if (item.is(ytNodes.LiveChatTextMessage)) {
      const text = extractSafeText(item.message).trim();
      if (!text) {
        return null;
      }
      const isOwner = isOwnerAuthor(item.author);
      const isModerator = Boolean(item.author?.is_moderator);
      const isMember = isMemberAuthor(item.author);
      return {
        id: item.id,
        source: 'innertube',
        kind: 'text',
        priority: computePriority({ isSuperChat: false, isMember }),
        authorId: item.author?.id ?? '',
        authorName: cleanNA(item.author?.name, 'Usuario'),
        isOwner,
        isModerator,
        isMember,
        isVerified: isVerifiedAuthor(item.author),
        text,
        publishedAt: toIsoTimestamp(item.timestamp_usec, item.timestamp),
      };
    }

    if (item.is(ytNodes.LiveChatPaidMessage)) {
      const isOwner = isOwnerAuthor(item.author);
      const isModerator = Boolean(item.author?.is_moderator);
      const isMember = isMemberAuthor(item.author);
      const text = extractSafeText(item.message).trim() || 'Super Chat';
      const amountDisplay = cleanNA(item.purchase_amount) || undefined;
      return {
        id: item.id,
        source: 'innertube',
        kind: 'superchat',
        priority: 'superchat',
        authorId: item.author?.id ?? '',
        authorName: cleanNA(item.author?.name, 'Usuario'),
        isOwner,
        isModerator,
        isMember,
        isVerified: isVerifiedAuthor(item.author),
        text,
        amountDisplay,
        publishedAt: toIsoTimestamp(item.timestamp_usec, item.timestamp),
      };
    }

    if (item.is(ytNodes.LiveChatPaidSticker)) {
      const isOwner = isOwnerAuthor(item.author);
      const isModerator = Boolean(item.author?.is_moderator);
      const isMember = isMemberAuthor(item.author);
      const amountDisplay = cleanNA(item.purchase_amount) || undefined;
      return {
        id: item.id,
        source: 'innertube',
        kind: 'supersticker',
        priority: 'superchat',
        authorId: item.author?.id ?? '',
        authorName: cleanNA(item.author?.name, 'Usuario'),
        isOwner,
        isModerator,
        isMember,
        isVerified: isVerifiedAuthor(item.author),
        text: cleanNA(item.sticker_accessibility_label, 'Super Sticker'),
        amountDisplay,
        publishedAt: toIsoTimestamp(item.timestamp_usec, item.timestamp),
      };
    }

    if (item.is(ytNodes.LiveChatMembershipItem)) {
      const msgText = extractSafeText(item.message).trim();
      const subText = extractSafeText(item.header_subtext).trim();
      const primaryText = extractSafeText(item.header_primary_text).trim();
      const body = msgText || subText || primaryText || 'Nuevo miembro';
      return {
        id: item.id,
        source: 'innertube',
        kind: 'membership',
        priority: 'member',
        authorId: item.author?.id ?? '',
        authorName: cleanNA(item.author?.name, 'Miembro'),
        isOwner: isOwnerAuthor(item.author),
        isModerator: Boolean(item.author?.is_moderator),
        isMember: true,
        isVerified: isVerifiedAuthor(item.author),
        text: body,
        publishedAt: toIsoTimestamp(item.timestamp_usec, item.timestamp),
      };
    }

    if (item.is(ytNodes.LiveChatSponsorshipsGiftPurchaseAnnouncement)) {
      const headerText = extractSafeText(item.header?.primary_text).trim() || 'Regaló membresías';
      const authorName = cleanNA(extractSafeText(item.header?.author_name), 'Suscriptor');
      return {
        id: item.id,
        source: 'innertube',
        kind: 'gift_membership',
        priority: 'member',
        authorId: item.author_external_channel_id ?? '',
        authorName,
        isOwner: false,
        isModerator: false,
        isMember: true,
        isVerified: false,
        text: headerText,
        publishedAt: toIsoTimestamp(item.timestamp_usec, Date.now()),
      };
    }

    return null;
  }
}
