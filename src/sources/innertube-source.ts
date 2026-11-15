import { Helpers, Innertube, YTNodes, type Misc, type YT } from 'youtubei.js';
import type { ChatEvent } from '../shared/schemas.js';
import {
  computePriority,
  extractYouTubeTarget,
  type ChatSource,
  type SourceCallbacks,
} from './types.js';

function isMemberAuthor(author: Misc.Author): boolean {
  if (author.is_public_subscriber) {
    return true;
  }
  for (const badge of author.badges) {
    if (badge.type === 'LiveChatAuthorBadge') {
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
  return new Date(fallbackMs).toISOString();
}

export class InnerTubeSource implements ChatSource {
  readonly name = 'innertube' as const;
  private innertube: Innertube | null = null;
  private liveChat: YT.LiveChat | null = null;
  private stopped = false;

  async start(target: string, callbacks: SourceCallbacks): Promise<void> {
    await this.stop();
    this.stopped = false;

    const parsed = extractYouTubeTarget(target);
    if (!parsed || parsed.kind === 'liveChatId') {
      throw new Error(`Invalid YouTube target for InnerTube: "${target}"`);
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

    const yt = await Innertube.create({
      retrieve_player: false,
      enable_session_cache: false,
    });
    if (this.stopped) {
      return;
    }
    this.innertube = yt;

    let videoId: string;
    if (parsed.kind === 'videoId') {
      videoId = parsed.videoId;
    } else {
      const resolved = await yt.resolveURL(parsed.liveUrl);
      const maybeId = resolved.payload?.videoId;
      if (typeof maybeId !== 'string' || !maybeId) {
        throw new Error(`No se encontró transmisión en vivo para ${parsed.handle}`);
      }
      videoId = maybeId;
    }

    const info = await yt.getBasicInfo(videoId);
    if (this.stopped) {
      return;
    }

    const chat = info.getLiveChat();
    this.liveChat = chat;

    chat.on('start', () => {
      if (this.stopped) {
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

    chat.on('chat-update', (action) => {
      if (this.stopped) {
        return;
      }
      const event = this.mapActionToEvent(action);
      if (event) {
        callbacks.onEvent(event);
      }
    });

    chat.on('error', (err: unknown) => {
      if (this.stopped) {
        return;
      }
      const normalized = err instanceof Error ? err : new Error(String(err));
      callbacks.onError?.(normalized);
    });

    chat.on('end', () => {
      if (this.stopped) {
        return;
      }
      callbacks.onError?.(new Error('La conexión de InnerTube finalizó'));
    });

    chat.start();
  }

  async stop(): Promise<void> {
    this.stopped = true;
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

  private mapActionToEvent(action: Helpers.YTNode): ChatEvent | null {
    if (!action.is(YTNodes.AddChatItemAction)) {
      return null;
    }
    const item = action.item;
    if (!item) {
      return null;
    }

    if (item.is(YTNodes.LiveChatTextMessage)) {
      const isOwner = Boolean(item.author.is_creator);
      const isModerator = Boolean(item.author.is_moderator);
      const isMember = isMemberAuthor(item.author);
      return {
        id: item.id,
        source: 'innertube',
        kind: 'text',
        priority: computePriority({ isSuperChat: false, isMember }),
        authorId: item.author.id,
        authorName: item.author.name || 'Usuario',
        isOwner,
        isModerator,
        isMember,
        isVerified: Boolean(item.author.is_verified),
        text: item.message.toString(),
        publishedAt: toIsoTimestamp(item.timestamp_usec, item.timestamp),
      };
    }

    if (item.is(YTNodes.LiveChatPaidMessage)) {
      return {
        id: item.id,
        source: 'innertube',
        kind: 'superchat',
        priority: 'superchat',
        authorId: item.author.id,
        authorName: item.author.name || 'Usuario',
        isOwner: Boolean(item.author.is_creator),
        isModerator: Boolean(item.author.is_moderator),
        isMember: isMemberAuthor(item.author),
        isVerified: Boolean(item.author.is_verified),
        text: item.message.toString(),
        amountDisplay: item.purchase_amount,
        publishedAt: toIsoTimestamp(item.timestamp_usec, item.timestamp),
      };
    }

    if (item.is(YTNodes.LiveChatPaidSticker)) {
      return {
        id: item.id,
        source: 'innertube',
        kind: 'supersticker',
        priority: 'superchat',
        authorId: item.author.id,
        authorName: item.author.name || 'Usuario',
        isOwner: Boolean(item.author.is_creator),
        isModerator: Boolean(item.author.is_moderator),
        isMember: isMemberAuthor(item.author),
        isVerified: Boolean(item.author.is_verified),
        text: item.sticker_accessibility_label || 'Super Sticker',
        amountDisplay: item.purchase_amount,
        publishedAt: toIsoTimestamp(item.timestamp_usec, item.timestamp),
      };
    }

    if (item.is(YTNodes.LiveChatMembershipItem)) {
      const body = item.message?.toString() || item.header_subtext?.toString() || 'Nuevo miembro';
      return {
        id: item.id,
        source: 'innertube',
        kind: 'membership',
        priority: 'member',
        authorId: item.author.id,
        authorName: item.author.name || 'Miembro',
        isOwner: Boolean(item.author.is_creator),
        isModerator: Boolean(item.author.is_moderator),
        isMember: true,
        isVerified: Boolean(item.author.is_verified),
        text: body,
        publishedAt: toIsoTimestamp(item.timestamp_usec, item.timestamp),
      };
    }

    if (item.is(YTNodes.LiveChatSponsorshipsGiftPurchaseAnnouncement)) {
      const headerText = item.header?.primary_text?.toString() || 'Regaló membresías';
      const authorName = item.header?.author_name?.toString() || 'Suscriptor';
      return {
        id: item.id,
        source: 'innertube',
        kind: 'gift_membership',
        priority: 'member',
        authorId: item.author_external_channel_id || '',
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
